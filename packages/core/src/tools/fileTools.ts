import { type ImageRef, MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, readImageHead } from '@icode/protocol';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { Tool, ToolOutcome } from '../loop/agentLoop.js';
import { SavedOutputs } from '../commands/savedOutput.js';
import type { Workspace } from './workspace.js';

// The tools that read the files of the workspace. Each result has a size
// limit, says when it was cut, and says how to get the rest.

export const READ_LIMITS = {
  /** The most lines one call gives. */
  maxLines: 400,
  /** The most bytes of text one call gives. */
  maxBytes: 32 * 1024,
  /** The most characters of one line that are given. */
  maxLineChars: 2000,
  /** The largest file that is read at all. */
  maxFileBytes: 8 * 1024 * 1024,
} as const;

/**
 * What was shown of a file: which version, and which of its lines were
 * given whole. An edit is accepted only against lines the model was given
 * whole, of the version that is still on the disk.
 */
export interface ReadReceipt {
  /** The hash of the whole content of the file as it was read. */
  readonly hash: string;
  /** The lines given whole, as ranges from and to, counted from 1, in order and apart. */
  readonly ranges: readonly (readonly [number, number])[];
}

/** What a conversation has been shown of the files it read. */
export class ReadLedger {
  readonly #receipts = new Map<string, ReadReceipt>();
  readonly #writes = new Map<string, number>();

  /** The receipt of a file, by its real path, when it was read. */
  get(real: string): ReadReceipt | undefined {
    return this.#receipts.get(real);
  }

  /** How often a tool of this conversation has written a file. Taken before a read, and given to `note`. */
  written(real: string): number {
    return this.#writes.get(real) ?? 0;
  }

  /**
   * Puts the receipt of a file a tool of this conversation has just written
   * in the place of the one it had: what the conversation knows of the file
   * is now what was written.
   */
  replace(real: string, receipt: ReadReceipt): void {
    this.#receipts.set(real, receipt);
    this.#writes.set(real, this.written(real) + 1);
  }

  /**
   * Forgets what was shown of a file that was put back to what it held
   * before: it is read again before it is edited. A read from before that
   * reaches the model afterwards is not noted either.
   */
  forget(real: string): void {
    this.#receipts.delete(real);
    this.#writes.set(real, this.written(real) + 1);
  }

  /**
   * Notes lines that were given whole. Lines of the same version add up.
   * Lines of another version replace what was noted: the file changed.
   *
   * @param since What `written` said when the file was read. A read from
   *   before a write that reaches the model after it is not noted: it showed
   *   the file as it no longer is, and the newer receipt stays.
   */
  note(real: string, hash: string, lines: readonly number[], since = this.written(real)): void {
    if (since !== this.written(real)) {
      return;
    }
    const before = this.#receipts.get(real);
    const seen = new Set<number>(lines);
    if (before?.hash === hash) {
      for (const [from, to] of before.ranges) {
        for (let line = from; line <= to; line += 1) {
          seen.add(line);
        }
      }
    }
    const ranges: [number, number][] = [];
    for (const line of [...seen].sort((one, other) => one - other)) {
      const last = ranges.at(-1);
      if (last?.[1] === line - 1) {
        last[1] = line;
      } else {
        ranges.push([line, line]);
      }
    }
    this.#receipts.set(real, { hash, ranges });
  }
}

/** A failure. Its words are this file's own, so they are also what the person is told. */
const failed = (content: string): ToolOutcome => ({ content, failed: true, summary: content });

/** The start of a text up to a length, without half of a character at its end. */
function wholeStart(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  // A character outside the basic plane is two units, and must not be cut in two.
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

function isLineNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** An image file for the model to see. What is larger than a provider takes is not given. */
function readImage(name: string, bytes: Buffer, images: ImageTaker): ToolOutcome | undefined {
  const head = readImageHead(bytes);
  if (head === undefined) {
    return undefined;
  }
  const size = `${String(head.width)} by ${String(head.height)} pixels`;
  if (Math.max(head.width, head.height) > MAX_IMAGE_SIDE || bytes.length > MAX_IMAGE_BYTES) {
    return failed(
      `Not read: the image ${name} has ${size} and ${String(bytes.length)} bytes. An image can have at most ${String(MAX_IMAGE_SIDE)} pixels on a side and ${String(MAX_IMAGE_BYTES)} bytes.`,
    );
  }
  const image = images.add(bytes);
  return image === undefined
    ? undefined
    : { content: `${name}, an image of ${size}.`, summary: `image, ${size}`, images: [image] };
}

/** Where a tool puts the bytes of an image it gives. From then on the image is only named. */
export interface ImageTaker {
  add(bytes: Uint8Array): ImageRef | undefined;
}

/**
 * The tool that returns lines of a text file, numbered. It gives at most a
 * stated number of lines and bytes per call, says how many lines the file
 * has, and says from which line to go on. With a place for images it gives
 * the model an image file to see.
 */
export function readFileTool(
  workspace: Workspace,
  ledger: ReadLedger,
  saved?: SavedOutputs,
  images?: ImageTaker,
): Tool {
  return {
    definition: {
      name: 'read_file',
      description: `Returns lines of a text file in the workspace, each with its line number. One call gives at most ${String(READ_LIMITS.maxLines)} lines; the answer says how many lines the file has and from which line to read on. Read a file before changing it.${images === undefined ? '' : ' A PNG, JPEG, GIF or WebP file is shown to you as an image.'}`,
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The file, as a path from the folder of the workspace.',
          },
          start_line: {
            type: 'integer',
            minimum: 1,
            description:
              'The first line to return, counted from 1. Left out, the file is read from its start.',
          },
          line_count: {
            type: 'integer',
            minimum: 1,
            description: 'How many lines to return at most. Left out, as many as one call gives.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    changes: false,
    timeoutMs: 30_000,
    check(input) {
      if (typeof input.path !== 'string' || input.path === '') {
        return 'path must be a text that names a file';
      }
      if (input.start_line !== undefined && !isLineNumber(input.start_line)) {
        return 'start_line must be a whole number from 1';
      }
      if (input.line_count !== undefined && !isLineNumber(input.line_count)) {
        return 'line_count must be a whole number from 1';
      }
      const unknown = Object.keys(input).find(
        (key) => !['path', 'start_line', 'line_count'].includes(key),
      );
      return unknown === undefined ? undefined : `there is no input named ${unknown}`;
    },
    target(input) {
      return typeof input.path === 'string' ? input.path : undefined;
    },
    async run(input, signal) {
      // The whole output of a command, kept by its name: it is read, never edited.
      const output =
        saved !== undefined && typeof input.path === 'string' && SavedOutputs.isName(input.path)
          ? input.path
          : undefined;
      let located: { real: string; relative: string };
      if (output !== undefined) {
        const real = saved?.path(output);
        if (real === undefined) {
          return failed(
            `Not read: no output is kept as ${output}. Only the latest long outputs are kept, while this window is open.`,
          );
        }
        located = { real, relative: output };
      } else {
        const found = await workspace.locate(input.path, 'read');
        if ('refused' in found) {
          return failed(`Not read: ${found.refused}.`);
        }
        if (!found.exists) {
          return failed(
            `Not read: there is no file ${found.relative === '' ? '.' : found.relative}.`,
          );
        }
        located = found;
      }
      const name = located.relative === '' ? '.' : located.relative;
      const since = ledger.written(located.real);
      // Opened once: what is judged is what is read, whatever becomes of
      // the name in between.
      let handle;
      try {
        handle = await open(located.real, 'r');
      } catch {
        return failed(`Not read: ${name} cannot be opened.`);
      }
      let bytes: Buffer;
      try {
        const found = await handle.stat();
        if (found.isDirectory()) {
          return failed(`Not read: ${name} is a folder. Use list_files to see what is in it.`);
        }
        if (!found.isFile()) {
          return failed(`Not read: ${name} is not a file that holds text.`);
        }
        if (found.size > READ_LIMITS.maxFileBytes) {
          return failed(
            `Not read: ${name} has ${String(found.size)} bytes, and files above ${String(READ_LIMITS.maxFileBytes)} bytes are not read. Use search_text to find what you need in it.`,
          );
        }
        bytes = await handle.readFile({ signal });
      } finally {
        await handle.close();
      }
      // A file may have grown while it was read.
      if (bytes.length > READ_LIMITS.maxFileBytes) {
        return failed(`Not read: ${name} is larger than a file that is read.`);
      }
      const image =
        output === undefined && images !== undefined ? readImage(name, bytes, images) : undefined;
      if (image !== undefined) {
        return image;
      }
      // What a command wrote may hold zero bytes, as text in UTF-16 does: they are left out below.
      if (output === undefined && bytes.subarray(0, 8192).includes(0)) {
        return failed(`Not read: ${name} is not a text file.`);
      }
      const hash = createHash('sha256').update(bytes).digest('hex');
      let text: string;
      try {
        // Strict: a file in another encoding would be shown wrongly, and an
        // edit made from what was shown would spoil it. What a command wrote is
        // shown as well as it can be: it is never edited. The decoder leaves
        // out a byte order mark at the start by itself.
        text = new TextDecoder('utf-8', { fatal: output === undefined }).decode(bytes);
        if (output !== undefined) {
          text = text.replaceAll('\0', '');
        }
      } catch {
        return failed(`Not read: ${name} is not text in UTF-8.`);
      }
      // Every kind of line end ends a line: a line feed, a carriage return
      // with a line feed, and a carriage return alone.
      const lines = text.split(/\r\n|\r|\n/);
      // A file that ends with a line end has no line after it.
      if (lines.at(-1) === '') {
        lines.pop();
      }
      const total = lines.length;
      if (total === 0) {
        return {
          content: `${name} is empty.`,
          summary: 'empty',
          ...(output === undefined
            ? {
                delivered: () => {
                  ledger.note(located.real, hash, [], since);
                },
              }
            : {}),
        };
      }
      const start = (input.start_line as number | undefined) ?? 1;
      if (start > total) {
        return failed(
          `Not read: ${name} has ${String(total)} lines, and line ${String(start)} was asked for.`,
        );
      }
      const most = Math.min(
        (input.line_count as number | undefined) ?? READ_LIMITS.maxLines,
        READ_LIMITS.maxLines,
      );
      const width = String(Math.min(total, start + most - 1)).length;
      const given: string[] = [];
      const whole: number[] = [];
      let size = 0;
      let next = start;
      for (; next <= total && given.length < most; next += 1) {
        const line = lines[next - 1] ?? '';
        const cut = line.length > READ_LIMITS.maxLineChars;
        const shown = cut
          ? `${wholeStart(line, READ_LIMITS.maxLineChars)} [this line was cut: it has ${String(line.length)} characters]`
          : line;
        const row = `${String(next).padStart(width)}\t${shown}`;
        const rowBytes = Buffer.byteLength(row) + 1;
        // At least one line is given, however long, so that a call always moves on.
        if (given.length > 0 && size + rowBytes > READ_LIMITS.maxBytes) {
          break;
        }
        size += rowBytes;
        given.push(row);
        if (!cut) {
          whole.push(next);
        }
      }
      const last = next - 1;
      const head = `${name}, lines ${String(start)} to ${String(last)} of ${String(total)}`;
      const more =
        last < total ? `\n[More lines follow. Read from line ${String(last + 1)} to go on.]` : '';
      return {
        content: `${head}\n${given.join('\n')}${more}`,
        summary: `lines ${String(start)} to ${String(last)} of ${String(total)}`,
        // Noted when the lines reach the model whole, and not before: a
        // result that was cut or left out for want of room showed nothing
        // that an edit may rest on.
        ...(output === undefined
          ? {
              delivered: () => {
                ledger.note(located.real, hash, whole, since);
              },
            }
          : {}),
      };
    },
  };
}
