import { type WriteStream, createWriteStream, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The whole output of a command that wrote more than the model is given at
// once, kept in a file of its own so that the model can read the rest. The
// files lie in a folder of this engine in the system's folder for
// temporary files, which only this user may open, and they go when the
// engine ends. The model knows a file by a name, never by its path: a path
// there would carry the person's name on the machine.

/** The limits of the files kept. */
export const SAVED_OUTPUT = {
  /** The most of one output that is kept, in bytes: what read_file reads at most. */
  maxBytes: 8 * 1024 * 1024,
  /** How many files are kept at once: the oldest goes when another comes. */
  keep: 20,
  /**
   * A folder of another engine not changed for this long is removed: one
   * that ended without its own removal, as when its window was ended by force.
   */
  leftMs: 24 * 60 * 60 * 1000,
} as const;

/** The start of the name of a folder of kept outputs. */
const FOLDER = 'icode-output-';

/** How the model names a file kept. */
const NAME = /^command-output:([1-9][0-9]{0,8})$/;

/** A file kept: the name the model knows it by, its lines, and whether its end was left out. */
export interface SavedFile {
  readonly name: string;
  readonly lines: number;
  readonly cut: boolean;
}

/** The files kept of the commands of one engine. */
export class SavedOutputs {
  readonly #parent: string;
  #folder: string | undefined;
  #count = 0;
  readonly #files = new Map<string, string>();

  /** @param parent The folder the folder of the files is made in: the system's, unless a test gives another. */
  constructor(parent: string = tmpdir()) {
    this.#parent = parent;
  }

  /**
   * Starts keeping what one command writes. Nothing is written to the disk
   * until the output passes `heldBytes`: most commands write less.
   */
  begin(heldBytes: number): SavingOutput {
    return new SavingOutput(heldBytes, () => this.#next());
  }

  /** The path of a file kept, by the name the model knows it by. */
  path(name: string): string | undefined {
    return NAME.test(name) ? this.#files.get(name) : undefined;
  }

  /** Whether a text has the form of the name of a file kept. */
  static isName(text: string): boolean {
    return NAME.test(text);
  }

  #next(): { name: string; path: string; keep: () => void } {
    // Made again when another engine took it for one left behind.
    if (this.#folder === undefined || !existsSync(this.#folder)) {
      const first = this.#folder === undefined;
      // Made only for this user, on every system: on Windows the folder for
      // temporary files is the user's own.
      const folder = mkdtempSync(join(this.#parent, FOLDER));
      this.#folder = folder;
      process.once('exit', () => {
        rmSync(folder, { recursive: true, force: true });
      });
      if (first) {
        void sweepLeft(this.#parent, folder);
      }
    }
    this.#count += 1;
    const name = `command-output:${String(this.#count)}`;
    const path = join(this.#folder, `${String(this.#count)}.txt`);
    return {
      name,
      path,
      keep: () => {
        this.#files.set(name, path);
        // The oldest go first: a map keeps the order things were put in.
        for (const [old, oldPath] of this.#files) {
          if (this.#files.size <= SAVED_OUTPUT.keep) {
            break;
          }
          this.#files.delete(old);
          unlink(oldPath).catch(() => undefined);
        }
      },
    };
  }
}

/** What one command writes, held until it passes a size, then written to a file. */
export class SavingOutput {
  readonly #heldBytes: number;
  readonly #next: () => { name: string; path: string; keep: () => void };
  readonly #held: Buffer[] = [];
  #size = 0;
  #written = 0;
  #lines = 0;
  #last = 0x0a;
  #cut = false;
  #failed = false;
  #file: { name: string; path: string; keep: () => void; stream: WriteStream } | undefined;

  constructor(heldBytes: number, next: () => { name: string; path: string; keep: () => void }) {
    this.#heldBytes = heldBytes;
    this.#next = next;
  }

  add(chunk: Buffer): void {
    if (this.#failed) {
      return;
    }
    this.#size += chunk.length;
    if (this.#file === undefined) {
      this.#held.push(chunk);
      if (this.#size <= this.#heldBytes) {
        return;
      }
      try {
        const next = this.#next();
        const stream = createWriteStream(next.path, { flags: 'wx', mode: 0o600 });
        stream.on('error', () => {
          this.#failed = true;
        });
        this.#file = { ...next, stream };
      } catch {
        this.#failed = true;
        return;
      }
      const held = this.#held.splice(0);
      for (const one of held) {
        this.#write(one);
      }
      return;
    }
    this.#write(chunk);
  }

  #write(chunk: Buffer): void {
    const room = SAVED_OUTPUT.maxBytes - this.#written;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) {
      this.#cut = true;
    }
    if (part.length === 0) {
      return;
    }
    // Counted as read_file counts: a line feed, a carriage return with a
    // line feed, and a carriage return alone each end a line.
    for (const byte of part) {
      if (byte === 0x0d || (byte === 0x0a && this.#last !== 0x0d)) {
        this.#lines += 1;
      }
      this.#last = byte;
    }
    this.#written += part.length;
    this.#file?.stream.write(part);
  }

  /** Ends the file and removes it: for a command whose end is not known. */
  async discard(): Promise<void> {
    const file = this.#file;
    this.#failed = true;
    if (file !== undefined) {
      await new Promise<void>((resolve) => {
        file.stream.end(() => {
          resolve();
        });
      });
      await unlink(file.path).catch(() => undefined);
    }
  }

  /**
   * Ends the file and resolves with what the model is told of it, or
   * `undefined` when nothing was written to the disk or the file could not be
   * written whole.
   */
  async end(): Promise<SavedFile | undefined> {
    const file = this.#file;
    if (file === undefined) {
      return undefined;
    }
    await new Promise<void>((resolve) => {
      file.stream.end(() => {
        resolve();
      });
      file.stream.once('error', () => {
        resolve();
      });
    });
    if (this.#failed) {
      await unlink(file.path).catch(() => undefined);
      return undefined;
    }
    file.keep();
    // A last line with no line end after it is a line too.
    return {
      name: file.name,
      lines: this.#lines + (this.#last === 0x0a || this.#last === 0x0d ? 0 : 1),
      cut: this.#cut,
    };
  }
}

/**
 * Removes the folders of kept outputs under a parent that no engine changed
 * for a day: left by an engine that ended without removing its own.
 */
export async function sweepLeft(
  parent: string,
  own: string,
  now: number = Date.now(),
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(parent, name);
    if (!name.startsWith(FOLDER) || path === own) {
      continue;
    }
    try {
      const found = await lstat(path);
      if (found.isDirectory() && now - found.mtimeMs > SAVED_OUTPUT.leftMs) {
        await rm(path, { recursive: true, force: true });
      }
    } catch {
      // Gone meanwhile, or this user may not remove it.
    }
  }
}
