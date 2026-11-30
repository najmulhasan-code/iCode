import { lstat, mkdir, open, readFile, readdir } from 'node:fs/promises';
import type { JournalFile } from './journal.js';
import { openJournalFile } from './journalFile.js';

/** What a path leads to. A link is told as a link, and is never followed. */
export type PathKind = 'file' | 'folder' | 'link' | 'other';

/**
 * What the store needs of a disk. Every operation may fail. Tests replace
 * it, so that each step of the store can be made to fail, and so that two
 * processes can be played against each other step by step.
 *
 * A failure that says the path exists has the code `EEXIST`, and one that
 * says it or its folder does not exist has the code `ENOENT`, as Node's own
 * failures have. Where a file stands in place of a folder on the way,
 * Windows says `ENOENT` as well and other systems say `ENOTDIR`; the store
 * asks what each of its folders is before it relies on either.
 */
export interface StoreFiles {
  /**
   * Makes one folder. It fails when something with its name exists, and
   * when the folder it would be in does not: no parent is ever made. Where
   * the system has such modes, the folder is for its user only; on Windows
   * it takes the permissions of the folder it is in.
   */
  makeFolder(path: string): Promise<void>;
  /** The names in a folder, in no order. */
  list(path: string): Promise<readonly string[]>;
  /** What the path leads to, or nothing when nothing is there. */
  kind(path: string): Promise<PathKind | undefined>;
  /** All bytes of a file. */
  read(path: string): Promise<Uint8Array>;
  /** Makes a file that must not exist, writes the bytes, and forces it to disk. */
  writeNew(path: string, bytes: Uint8Array): Promise<void>;
  /** Makes a journal file that must not exist, and keeps it open. */
  openNew(path: string): Promise<JournalFile>;
  /**
   * Forces a folder to disk where the system can do that. On Windows, with
   * the file operations Node offers, a folder can be opened and cannot be
   * forced: that one refusal is passed over there. Every other failure is a
   * failure, on every system.
   */
  forceFolder(path: string): Promise<void>;
}

/** Whether a failure has the given code. */
export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

/** How Windows refuses to force a folder that it has opened. */
const UNFORCEABLE = 'EPERM';

/** The store's files on a local disk. */
export const diskFiles: StoreFiles = {
  async makeFolder(path) {
    await mkdir(path, { mode: 0o700 });
  },
  async list(path) {
    return readdir(path);
  },
  async kind(path) {
    try {
      const found = await lstat(path);
      if (found.isSymbolicLink()) {
        return 'link';
      }
      return found.isDirectory() ? 'folder' : found.isFile() ? 'file' : 'other';
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return undefined;
      }
      throw error;
    }
  },
  async read(path) {
    return readFile(path);
  },
  async writeNew(path, bytes) {
    // "x" makes the creation fail when the name exists.
    const handle = await open(path, 'wx', 0o600);
    try {
      let written = 0;
      while (written < bytes.length) {
        written += (await handle.write(bytes, written, bytes.length - written, written))
          .bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  openNew(path) {
    return openJournalFile(path, 'create');
  },
  async forceFolder(path) {
    let handle;
    try {
      handle = await open(path, 'r');
      await handle.sync();
    } catch (error) {
      // On Windows a folder can be opened and cannot be forced. What that
      // leaves open is stated where the store says what a power cut can undo.
      if (process.platform !== 'win32' || !hasCode(error, UNFORCEABLE)) {
        throw error;
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
  },
};
