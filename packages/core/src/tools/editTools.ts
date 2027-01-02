import {
  type ChangedPlace,
  MAX_CHANGE_CHARS,
  type ProposedChange,
  isProposedChange,
} from '@icode/protocol';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, access, lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import type { Proposal, Tool, ToolOutcome } from '../loop/agentLoop.js';
import { READ_LIMITS, type ReadLedger } from './fileTools.js';
import { changedFiles } from './tools.js';
import { type Located, type Workspace, fileName } from './workspace.js';

// The tools that change the files of the workspace. Each works in two
// steps. It first works out the exact change and makes nothing of it. Then,
// when the change may be made, it looks at the file once more and puts the
// new content in its place in one step, so that a file is never left half
// written and nothing is written over that was not seen.

export const EDIT_LIMITS = {
  /** The most bytes of the text to replace and of its replacement together. */
  maxTextBytes: 64 * 1024,
  /** The most bytes of a new file. */
  maxCreateBytes: 256 * 1024,
  /** The most time working out a change, or making it, may take, in milliseconds. */
  timeoutMs: 15_000,
  /**
   * How long after it was asked for a change is still begun, in
   * milliseconds. Less than the time above, so that a change the loop has
   * given up waiting for is not made afterwards.
   */
  applyMs: 10_000,
  /** How often putting a file in place is tried when another program holds it for a moment. */
  renameTries: 5,
  /** The wait between two such tries, in milliseconds. */
  renameWaitMs: 100,
} as const;

/** How many lines around a change are shown with it, on each side. */
const CONTEXT_LINES = 3;

/**
 * What a turn keeps so that its changes can be taken back. Asked before a
 * file is changed: it is given what the file held, and says whether it
 * kept it. Without one, a change is told as one that cannot be undone.
 */
export interface ChangeRecorder {
  /**
   * @param before What the file held, or nothing for a file that was not there.
   * @returns Whether the change can be taken back afterwards.
   */
  canKeep(real: string, before: Uint8Array | undefined): boolean | Promise<boolean>;
  /**
   * A mark of the turn that runs now, taken when a change is worked out and
   * given back when it was made: a change that is made after its turn ended
   * is then of no turn, and never of the next one.
   */
  mark(): unknown;
  /**
   * Told just before a file is written: what is returned is called once the
   * writing is over, made or not. Other conversations learn by it that the
   * file was written then by this one.
   */
  writing?(real: string): () => void;
  /** Told once a change was made: what the file held before, and the hashes around the change. */
  made(change: {
    readonly real: string;
    /** The folder of the workspace the file is in, as the client gave it, and the path from it. */
    readonly folder: string;
    readonly path: string;
    readonly before: Uint8Array | undefined;
    /** What the file holds now, or nothing when it was taken away. */
    readonly after: Uint8Array | undefined;
    readonly hashBefore: string | undefined;
    readonly hashAfter: string | undefined;
    /** The mark taken when the change was worked out. */
    readonly mark: unknown;
    /** The number of the reply whose change was taken back by this one, when it was. */
    readonly takesBack?: number;
  }): void;
}

/** Does the writing of a file, told to the recorder while it lasts. */
async function writtenBy<T>(
  recorder: ChangeRecorder | undefined,
  real: string,
  work: () => Promise<T>,
): Promise<T> {
  const over = recorder?.writing?.(real);
  try {
    return await work();
  } finally {
    over?.();
  }
}

/** A failure. Its words are this file's own, so they are also what the person is told. */
const failed = (content: string): ToolOutcome => ({ content, failed: true, summary: content });

/**
 * An edit that does not fit what the file holds or what the model read of it.
 * How to mend it is a matter of the model alone, which does so in its next
 * step: the person is told no more than that.
 */
const unfit = (content: string): ToolOutcome => ({
  content,
  failed: true,
  summary: 'iCode has to look at the file again first',
});

export const hashOf = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** The lines of a text, as `read_file` counts them: every kind of line end ends a line. */
function linesOf(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  // A text that ends with a line end has no line after it.
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines;
}

/** How many line ends a text holds, each kind counted once. */
const lineEndsIn = (text: string): number => text.match(/\r\n|\r|\n/g)?.length ?? 0;

/** Whether a text holds half of a character, which would be written as other bytes than shown. */
const hasHalfCharacter = (text: string): boolean =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

/** What is wrong with a text a model wants written, or nothing. */
function textProblem(name: string, value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return `${name} must be a text`;
  }
  if (value.includes('\0')) {
    return `${name} holds a character that no text file holds`;
  }
  if (hasHalfCharacter(value)) {
    return `${name} holds half of a character`;
  }
  // A carriage return alone would be written as a line end of a kind of
  // its own, into a file that uses another.
  if (/\r(?!\n)/.test(value)) {
    return `${name} holds a carriage return that is no part of a line end: end lines with a line feed`;
  }
  return undefined;
}

/**
 * The line end a file uses, when it uses one throughout: a text is brought
 * to it before it is matched and written, so that a change never mixes line
 * ends. Nothing for a file that mixes them already, which is matched and
 * written with the texts as they are.
 */
function lineEndOf(text: string): '\r\n' | '\n' | undefined {
  const both = text.match(/\r\n/g)?.length ?? 0;
  const feeds = (text.match(/\n/g)?.length ?? 0) - both;
  const returns = (text.match(/\r/g)?.length ?? 0) - both;
  if (returns > 0 || (both > 0 && feeds > 0)) {
    return undefined;
  }
  return both > 0 ? '\r\n' : '\n';
}

const withLineEnd = (text: string, lineEnd: '\r\n' | '\n' | undefined): string => {
  if (lineEnd === undefined) {
    return text;
  }
  const plain = text.replace(/\r\n/g, '\n');
  return lineEnd === '\n' ? plain : plain.replace(/\n/g, '\r\n');
};

const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);
const startsWithBom = (bytes: Uint8Array): boolean =>
  bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

/** The bytes of a text, after a byte order mark when the file had one. */
function bytesOf(text: string, bom: boolean): Uint8Array {
  const body = Buffer.from(text, 'utf8');
  return bom ? Buffer.concat([BOM, body]) : body;
}

/**
 * One change at a time in the whole engine: two conversations never look at
 * a file and write it in between each other.
 */
let writing: Promise<unknown> = Promise.resolve();
export function alone<T>(work: () => Promise<T>): Promise<T> {
  const mine = writing.then(work, work);
  writing = mine.then(
    () => undefined,
    () => undefined,
  );
  return mine;
}

/** What a file holds now, or why it cannot be changed. Opened once: what is judged is what is read. */
export async function readForChange(
  real: string,
  name: string,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mode: number } | ToolOutcome> {
  let handle;
  try {
    handle = await open(real, 'r');
  } catch {
    return failed(`Not edited: ${name} cannot be opened.`);
  }
  try {
    const found = await handle.stat();
    if (!found.isFile()) {
      return failed(`Not edited: ${name} is not a file that holds text.`);
    }
    if (found.size > READ_LIMITS.maxFileBytes) {
      return failed(`Not edited: ${name} is larger than a file that is read.`);
    }
    // A file with a second name elsewhere would lose it: the new content
    // takes the place of this name only.
    if (found.nlink > 1) {
      return failed(`Not edited: ${name} has a second name on the disk, which an edit would cut.`);
    }
    const bytes = await handle.readFile(signal === undefined ? {} : { signal });
    // A file may have grown while it was read.
    if (bytes.length > READ_LIMITS.maxFileBytes) {
      return failed(`Not edited: ${name} is larger than a file that is read.`);
    }
    return { bytes, mode: found.mode & 0o777 };
  } catch {
    return failed(`Not edited: ${name} cannot be read.`);
  } finally {
    // What was read is whole or it is not: closing changes nothing about it.
    await handle.close().catch(() => undefined);
  }
}

/** Lines that differ between two texts: the number of the first, those that go and those that come. */
type ChangedLines = Pick<ChangedPlace, 'line' | 'removed' | 'added'>;

function changedLines(old: readonly string[], now: readonly string[], line = 1): ChangedLines {
  let same = 0;
  while (same < old.length && same < now.length && old[same] === now[same]) {
    same += 1;
  }
  let tail = 0;
  while (
    tail < old.length - same &&
    tail < now.length - same &&
    old[old.length - 1 - tail] === now[now.length - 1 - tail]
  ) {
    tail += 1;
  }
  return {
    line: line + same,
    removed: old.slice(same, old.length - tail),
    added: now.slice(same, now.length - tail),
  };
}

/** A line after some edits, with its place among the lines before them, unless an edit brought it. */
interface Traced {
  readonly text: string;
  readonly from?: number;
}

/**
 * The places where lines changed, in order, each with a few lines around it.
 * No line stands in two. An edit can bring back a line that one before it
 * took away: that is no change, unless the file mixes line ends, where the
 * line can have got another end.
 */
function changedPlaces(
  old: readonly string[],
  now: readonly Traced[],
  mixed: boolean,
): readonly ChangedPlace[] {
  const changed: ChangedLines[] = [];
  let at = 0;
  let added: string[] = [];
  for (const { text, from } of [...now, { text: '', from: old.length }]) {
    if (from === undefined) {
      added.push(text);
      continue;
    }
    const removed = old.slice(at, from);
    const lines = mixed ? { line: at + 1, removed, added } : changedLines(removed, added, at + 1);
    if (lines.removed.length + lines.added.length > 0) {
      changed.push(lines);
    }
    added = [];
    at = from + 1;
  }
  let shown = 0;
  return changed.map(({ line, removed, added: come }, index) => {
    const start = line - 1;
    const end = start + removed.length;
    const next = (changed[index + 1]?.line ?? old.length + 1) - 1;
    const after = old.slice(end, Math.min(end + CONTEXT_LINES, next));
    const before = old.slice(Math.max(shown, start - CONTEXT_LINES), start);
    shown = end + after.length;
    return { line, before, removed, added: come, after };
  });
}

/** Lines as ranges from and to, in order and apart. */
function rangesOf(lines: Iterable<number>): [number, number][] {
  const ranges: [number, number][] = [];
  for (const line of [...new Set(lines)].sort((one, other) => one - other)) {
    const last = ranges.at(-1);
    if (last?.[1] === line - 1) {
      last[1] = line;
    } else {
      ranges.push([line, line]);
    }
  }
  return ranges;
}

/**
 * Puts new content in the place of a file in one step: written beside it
 * under a name of its own, forced to the disk, and renamed over it. The
 * file beside it is taken away afterwards, however this ends.
 *
 * @param still Asked before every try: whether the file is still what it was.
 * @param late Asked before every try, and again once `still` has answered:
 *   whether it is too late to begin.
 * @returns Why it was not done, or nothing when it was.
 */
export async function putInPlace(
  real: string,
  bytes: Uint8Array,
  mode: number,
  still: () => Promise<boolean>,
  late: () => boolean,
): Promise<string | undefined> {
  const beside = `${real}.${randomBytes(6).toString('hex')}.tmp`;
  let handle;
  try {
    // Exclusively: a name that is there already is never written into.
    handle = await open(beside, 'wx', mode);
  } catch {
    return 'the new content could not be written beside it';
  }
  let renamed = false;
  try {
    try {
      await handle.writeFile(bytes);
      if (process.platform !== 'win32') {
        // Set once more: the system takes rights away from a file as it is made.
        await handle.chmod(mode);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 1; ; attempt += 1) {
      if (late()) {
        return 'it could not be made in time';
      }
      if (!(await still())) {
        return 'it was changed by something else in the meantime';
      }
      // Looking at the file takes time of its own.
      if (late()) {
        return 'it could not be made in time';
      }
      try {
        await rename(beside, real);
        renamed = true;
        return undefined;
      } catch (error) {
        const code = (error as { code?: string }).code;
        // Another program can hold a file for a moment: a scanner, a watcher.
        const held = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!held) {
          return 'the new content could not be put in its place';
        }
        if (attempt >= EDIT_LIMITS.renameTries) {
          return 'another program holds the file';
        }
        await wait(EDIT_LIMITS.renameWaitMs);
      }
    }
  } catch {
    return 'the new content could not be written';
  } finally {
    if (!renamed) {
      await unlink(beside).catch(() => undefined);
    }
  }
}

function nameFor({ folders }: Workspace, { folder, relative }: Located): string {
  return fileName(folders[0]?.folder ?? folder, folder, relative);
}

/**
 * What one edit makes of a text, or why it cannot be made. `ranges` are the
 * lines of the text the model was given whole.
 */
function edited(
  text: string,
  input: Readonly<Record<string, unknown>>,
  name: string,
  ranges: readonly (readonly [number, number])[],
): { readonly text: string; readonly lines: ChangedLines } | ToolOutcome {
  const lineEnd = lineEndOf(text);
  const old = withLineEnd(input.old_text as string, lineEnd);
  const next = withLineEnd(input.new_text as string, lineEnd);
  if (old === '' && text !== '') {
    return unfit(`Not edited: old_text is empty, and ${name} is not. Give the text to replace.`);
  }
  const at = text.indexOf(old);
  if (at < 0) {
    return unfit(
      `Not edited: old_text does not occur in ${name}. It must match the file exactly, with its spaces and line breaks, and without line numbers.`,
    );
  }
  if (old !== '' && text.includes(old, at + 1)) {
    return unfit(
      `Not edited: old_text occurs more than once in ${name}. Include more of the lines around it, so that it occurs once.`,
    );
  }
  // In a file that mixes line ends, a text can start between the two
  // characters of a line end, or make one of a carriage return that
  // stood alone: the line before would change without being named.
  if (at > 0 && text[at - 1] === '\r' && (text[at] === '\n' || next.startsWith('\n'))) {
    return unfit(
      `Not edited: old_text starts in the middle of a line end of ${name}. Give whole lines.`,
    );
  }
  const endsLine = (piece: string): boolean => /[\r\n]$/.test(piece);
  let result = text.slice(0, at) + next + text.slice(at + old.length);
  // The file keeps its last line end as it was found, there or not: a
  // line end is not shown, so it is not changed along with other lines.
  if (text !== '' && result !== '') {
    if (endsLine(text) && !endsLine(result)) {
      result += text.endsWith('\r\n') ? '\r\n' : text.slice(-1);
    } else if (!endsLine(text) && endsLine(result)) {
      result = result.replace(/[\r\n]+$/, '');
    }
  }
  if (old === next || result === text) {
    return failed(`Not edited: the change would leave ${name} as it is.`);
  }
  // The lines the change touches must all have been given whole. The
  // line after the text counts too, unless it is left as it is: when
  // both texts end a line, or whole lines are taken away.
  const total = linesOf(text).length;
  const first = lineEndsIn(text.slice(0, at)) + 1;
  const atLineStart = at === 0 || /[\r\n]/.test(text[at - 1] ?? '');
  const spared = endsLine(old) && (endsLine(next) || (next === '' && atLineStart));
  const reach = lineEndsIn(old) - (spared ? 1 : 0);
  const last = Math.min(Math.max(total, 1), first + Math.max(0, reach));
  if (total > 0) {
    const seen = (line: number): boolean => ranges.some(([from, to]) => line >= from && line <= to);
    for (let line = first; line <= last; line += 1) {
      if (!seen(line)) {
        return unfit(
          `Not edited: line ${String(line)} of ${name} was not read whole. Read lines ${String(first)} to ${String(last)}, then make the change.`,
        );
      }
    }
  }
  const lines = changedLines(linesOf(text), linesOf(result));
  if (lines.removed.length + lines.added.length === 0) {
    return failed(
      `Not edited: the change is only in how lines of ${name} end, which is not shown and so not made.`,
    );
  }
  return { text: result, lines };
}

/**
 * The lines of a file the model knows after an edit: those before it as they
 * were, those of the edit, which it wrote, and those after it, moved.
 */
function knownAfter(
  ranges: readonly (readonly [number, number])[],
  { line: first, removed, added }: ChangedLines,
): [number, number][] {
  const moved = added.length - removed.length;
  const end = first + removed.length - 1;
  const known: number[] = added.map((_, index) => first + index);
  for (const [from, to] of ranges) {
    for (let line = from; line <= to; line += 1) {
      if (line < first) {
        known.push(line);
      } else if (line > end) {
        known.push(line + moved);
      }
    }
  }
  return rangesOf(known);
}

/** Guarded files, and changes that cannot be taken back, keep a question of their own. */
const askedTogether: NonNullable<Tool['askedTogether']> = (ask) => {
  const { undoable, guarded, left } = ask as ProposedChange;
  return undoable && !guarded && left === undefined;
};

/**
 * The tool that replaces one piece of text in a file with another. The file
 * must have been read in this conversation, be unchanged since, and hold
 * the text to replace exactly once, within lines the model was given whole.
 */
export function editFileTool(
  workspace: Workspace,
  ledger: ReadLedger,
  recorder?: ChangeRecorder,
): Tool {
  return {
    definition: {
      name: 'edit_file',
      description:
        'Replaces one piece of text in a file of the workspace with another. Read the file with read_file first: what a search showed of it does not count. old_text must be copied exactly from the file, without the line numbers, and must occur exactly once in it: when it occurs more often, include more of the lines around it. To insert, replace a line with itself and the new lines. To delete, give an empty new_text. Give all edits of one file right after one another in one reply: they are then one change, which the person is asked about once.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The file, as a path from the folder of the workspace.',
          },
          old_text: { type: 'string', description: 'The exact text to replace.' },
          new_text: { type: 'string', description: 'The text to put in its place.' },
        },
        required: ['path', 'old_text', 'new_text'],
        additionalProperties: false,
      },
    },
    changes: true,
    timeoutMs: EDIT_LIMITS.timeoutMs,
    check(input) {
      if (typeof input.path !== 'string' || input.path === '') {
        return 'path must be a text that names a file';
      }
      const wrong =
        textProblem('old_text', input.old_text) ?? textProblem('new_text', input.new_text);
      if (wrong !== undefined) {
        return wrong;
      }
      const old = input.old_text as string;
      const next = input.new_text as string;
      if (old === next) {
        return 'old_text and new_text are the same, so nothing would change';
      }
      if (Buffer.byteLength(old) + Buffer.byteLength(next) > EDIT_LIMITS.maxTextBytes) {
        return `old_text and new_text together are more than ${String(EDIT_LIMITS.maxTextBytes)} bytes: make the change in smaller pieces`;
      }
      const unknown = Object.keys(input).find(
        (key) => !['path', 'old_text', 'new_text'].includes(key),
      );
      return unknown === undefined ? undefined : `there is no input named ${unknown}`;
    },
    target(input) {
      return typeof input.path === 'string' ? input.path : undefined;
    },
    run() {
      // The loop makes a change only through `prepare`.
      return Promise.resolve(failed('Not edited: a change is made only after it was worked out.'));
    },
    joins: (before, input) => before.path === input.path,
    askedTogether,
    async prepare(input, signal, more = []): Promise<Proposal | ToolOutcome> {
      const located = await workspace.locate(input.path, 'write');
      if ('refused' in located) {
        return failed(`Not edited: ${located.refused}.`);
      }
      const name = located.relative === '' ? '.' : located.relative;
      if (!located.exists) {
        return failed(`Not edited: there is no file ${name}. Use create_file to make a new file.`);
      }
      const receipt = ledger.get(located.real);
      if (receipt === undefined) {
        return unfit(`Not edited: read ${name} first, with read_file.`);
      }
      const read = await readForChange(located.real, name, signal);
      if ('content' in read) {
        return read;
      }
      try {
        await access(located.real, constants.W_OK);
      } catch {
        return failed(`Not edited: ${name} may not be written.`);
      }
      const hashBefore = hashOf(read.bytes);
      if (hashBefore !== receipt.hash) {
        return unfit(
          `Not edited: ${name} was changed since it was read. Read it again, then make the change.`,
        );
      }
      if (read.bytes.includes(0)) {
        return failed(`Not edited: ${name} is not a text file.`);
      }
      const bom = startsWithBom(read.bytes);
      let text: string;
      try {
        // The decoder leaves out a byte order mark at the start by itself.
        text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
      } catch {
        return failed(`Not edited: ${name} is not text in UTF-8.`);
      }
      // One after the other, as the model wrote them: each finds what those
      // before it made of the text. One that does not fit changes nothing.
      const inputs = [input, ...more];
      const leftOut = new Map<number, ToolOutcome>();
      const old = linesOf(text);
      let now: Traced[] = old.map((line, from) => ({ text: line, from }));
      let result = text;
      let { ranges } = receipt;
      for (const [at, one] of inputs.entries()) {
        const made = edited(result, one, name, ranges);
        if ('content' in made) {
          leftOut.set(at, made);
          continue;
        }
        const { line, removed, added } = made.lines;
        now = now.toSpliced(line - 1, removed.length, ...added.map((come) => ({ text: come })));
        ranges = knownAfter(ranges, made.lines);
        result = made.text;
      }
      const [wrong] = leftOut.values();
      const fit = inputs.length - leftOut.size;
      if (wrong !== undefined && fit === 0) {
        return inputs.length === 1
          ? wrong
          : {
              ...wrong,
              content: [...leftOut.values()]
                .map(({ content }, at) => `Edit ${String(at + 1)}: ${content}`)
                .join('\n'),
            };
      }
      const bytes = bytesOf(result, bom);
      if (bytes.length > READ_LIMITS.maxFileBytes) {
        return failed(`Not edited: ${name} would become larger than a file that is read.`);
      }
      let places = changedPlaces(old, now, lineEndOf(text) === undefined);
      // What is shown has a size it may have. The lines around the change
      // are left out before that, and the lines of the change never.
      const chars = (...some: (readonly string[])[]): number =>
        some.flat().reduce((sum, line) => sum + line.length + 1, 0);
      const changed = places.reduce((sum, one) => sum + chars(one.removed, one.added), 0);
      if (changed > MAX_CHANGE_CHARS) {
        return failed(
          `Not edited: the lines of ${name} that would change are too long to be shown whole.`,
        );
      }
      if (
        changed + places.reduce((sum, one) => sum + chars(one.before, one.after), 0) >
        MAX_CHANGE_CHARS
      ) {
        places = places.map((one) => ({ ...one, before: [], after: [] }));
      }
      const [first, ...others] = places;
      if (first === undefined) {
        return failed(`Not edited: the edits together would leave ${name} as it is.`);
      }
      const hashAfter = hashOf(bytes);
      const change: ProposedChange = {
        kind: 'edit',
        root: located.folder,
        path: located.relative,
        ...first,
        undoable: (await recorder?.canKeep(located.real, read.bytes)) ?? false,
        guarded: located.guarded,
        ...(others.length === 0 ? {} : { more: others }),
        ...(inputs.length === 1 ? {} : { edits: fit }),
        ...(leftOut.size === 0 ? {} : { left: leftOut.size }),
      };
      const mark = recorder?.mark();
      if (!isProposedChange(change)) {
        return failed(`Not edited: the change to ${name} cannot be shown, so it is not made.`);
      }
      const apply = (): Promise<ToolOutcome> => {
        const until = Date.now() + EDIT_LIMITS.applyMs;
        return alone(() =>
          writtenBy(recorder, located.real, async () => {
            /** Whether the file is still what the change was worked out from. */
            const still = async (): Promise<boolean> => {
              const now = await readForChange(located.real, name);
              return !('content' in now) && hashOf(now.bytes) === hashBefore;
            };
            const problem = await putInPlace(
              located.real,
              bytes,
              read.mode,
              still,
              () => Date.now() > until,
            );
            if (problem !== undefined) {
              return failed(`Not edited: ${name} was left as it is, because ${problem}.`);
            }
            // What the conversation was shown is now the new content.
            ledger.replace(located.real, { hash: hashAfter, ranges });
            recorder?.made({
              real: located.real,
              folder: located.folder,
              path: located.relative,
              before: read.bytes,
              after: bytes,
              hashBefore,
              hashAfter,
              mark,
            });
            const gone = places.reduce((sum, { removed }) => sum + removed.length, 0);
            const come = places.reduce((sum, { added }) => sum + added.length, 0);
            const words = `${String(gone)} ${gone === 1 ? 'line' : 'lines'} removed, ${String(come)} added`;
            const where =
              fit === 1 ? `from line ${String(first.line)}` : `with ${String(fit)} edits at once`;
            return {
              content: `Edited ${name} ${where}: ${words}. You need not read it again to go on editing it.`,
              summary: words,
              ...changedFiles([{ path: nameFor(workspace, located), how: 'edited' }]),
            };
          }),
        );
      };
      return { ask: change, apply, ...(leftOut.size === 0 ? {} : { leftOut }) };
    },
  };
}

/**
 * Takes away a file that was made here and could not be finished, and
 * closes it. It is taken away only when the name still leads to the file
 * that was made and that file holds exactly what was left in it here.
 * Anything else may be the work of the person or of another program, also
 * a shorter or an empty file, and is left.
 *
 * @param left What the file was left holding here, when that is known:
 *   nothing, or all of it. Not given when writing stopped part of the way,
 *   and the file is then always left.
 * @returns Whether the file is gone.
 */
async function takenBack(
  real: string,
  handle: FileHandle,
  left: Uint8Array | undefined,
): Promise<boolean> {
  try {
    if (left === undefined) {
      return false;
    }
    const made = await handle.stat({ bigint: true });
    const named = await lstat(real, { bigint: true });
    // On Windows an open file and its name report different numbers for
    // the volume, so the volume is compared elsewhere only. The number of
    // the file tells files of one volume apart where the file system gives
    // every file its own; a file without a number is not known to be the
    // one made here.
    const sameVolume = process.platform === 'win32' || named.dev === made.dev;
    if (!named.isFile() || !sameVolume || made.ino === 0n || named.ino !== made.ino) {
      return false;
    }
    if (named.size !== BigInt(left.length)) {
      return false;
    }
    const holds = await readFile(real);
    if (!holds.equals(left)) {
      return false;
    }
    await unlink(real);
    return true;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The tool that makes a new file with given content. It never writes over a
 * file that is there.
 */
export function createFileTool(
  workspace: Workspace,
  ledger: ReadLedger,
  recorder?: ChangeRecorder,
): Tool {
  return {
    definition: {
      name: 'create_file',
      description:
        'Makes a new text file in the workspace with the content given. The folder must be there already, and the file must not: to change a file that is there, use edit_file. Make and edit the files of a task right after one another in one reply: the person is then asked about all of them once. Give a large file a reply of its own: a reply that is cut off for its length writes none of its files.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The new file, as a path from the folder of the workspace.',
          },
          content: { type: 'string', description: 'The whole content of the new file.' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
    changes: true,
    timeoutMs: EDIT_LIMITS.timeoutMs,
    check(input) {
      if (typeof input.path !== 'string' || input.path === '') {
        return 'path must be a text that names a file';
      }
      const wrong = textProblem('content', input.content);
      if (wrong !== undefined) {
        return wrong;
      }
      if (Buffer.byteLength(input.content as string) > EDIT_LIMITS.maxCreateBytes) {
        return `content is more than ${String(EDIT_LIMITS.maxCreateBytes)} bytes: make a smaller file, and add to it with edit_file`;
      }
      const unknown = Object.keys(input).find((key) => !['path', 'content'].includes(key));
      return unknown === undefined ? undefined : `there is no input named ${unknown}`;
    },
    target(input) {
      return typeof input.path === 'string' ? input.path : undefined;
    },
    run() {
      // The loop makes a change only through `prepare`.
      return Promise.resolve(failed('Not created: a change is made only after it was worked out.'));
    },
    askedTogether,
    async prepare(input): Promise<Proposal | ToolOutcome> {
      const located = await workspace.locate(input.path, 'write');
      if ('refused' in located) {
        return failed(`Not created: ${located.refused}.`);
      }
      const name = located.relative === '' ? '.' : located.relative;
      if (located.exists) {
        return failed(
          `Not created: ${name} is there already. Use edit_file to change it, after reading it.`,
        );
      }
      const content = input.content as string;
      const bytes = bytesOf(content, false);
      const lines = linesOf(content);
      const hashAfter = hashOf(bytes);
      const change: ProposedChange = {
        kind: 'create',
        root: located.folder,
        path: located.relative,
        line: 1,
        before: [],
        removed: [],
        // A file without content is shown as its one empty line.
        added: lines.length === 0 ? [''] : lines,
        after: [],
        undoable: (await recorder?.canKeep(located.real, undefined)) ?? false,
        guarded: located.guarded,
      };
      const mark = recorder?.mark();
      if (!isProposedChange(change)) {
        return failed(`Not created: the new file ${name} cannot be shown, so it is not made.`);
      }
      const apply = (): Promise<ToolOutcome> => {
        const until = Date.now() + EDIT_LIMITS.applyMs;
        return alone(() =>
          writtenBy(recorder, located.real, async () => {
            if (Date.now() > until) {
              return failed(`Not created: ${name} could not be made in time.`);
            }
            let handle;
            try {
              // Exclusively, on the name itself: a file that appeared in the
              // meantime is never written over.
              handle = await open(located.real, 'wx');
            } catch (error) {
              return failed(
                (error as { code?: string }).code === 'EEXIST'
                  ? `Not created: ${name} appeared in the meantime, and was left as it is.`
                  : `Not created: ${name} could not be made.`,
              );
            }
            // What the file was left holding here: nothing so far.
            let left: Uint8Array | undefined = new Uint8Array(0);
            try {
              // Opening takes time of its own: nothing is written after the time is over.
              if (Date.now() > until) {
                throw new Error('late');
              }
              // While it is written, how much of it is in the file is not known.
              left = undefined;
              await handle.writeFile(bytes);
              left = bytes;
              await handle.sync();
            } catch {
              const gone = await takenBack(located.real, handle, left);
              return failed(
                gone
                  ? `Not created: the content of ${name} could not be written.`
                  : `The file ${name} was made, and writing its content failed. What it holds is not known.`,
              );
            }
            // The content is on the disk: closing adds nothing to it.
            await handle.close().catch(() => undefined);
            // The model wrote every line of it.
            ledger.replace(located.real, {
              hash: hashAfter,
              ranges: lines.length === 0 ? [] : [[1, lines.length]],
            });
            recorder?.made({
              real: located.real,
              folder: located.folder,
              path: located.relative,
              before: undefined,
              after: bytes,
              hashBefore: undefined,
              hashAfter,
              mark,
            });
            const words = `${String(lines.length)} ${lines.length === 1 ? 'line' : 'lines'}`;
            return {
              content: `Created ${name} with ${words}. You need not read it to go on editing it.`,
              summary: words,
              ...changedFiles([{ path: nameFor(workspace, located), how: 'made' }]),
            };
          }),
        );
      };
      return { ask: change, apply };
    },
  };
}
