import { lstat, mkdir, open, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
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
   * Forces a file that is there to disk, as it is now. For a file another
   * process wrote a moment ago and may not have forced yet.
   */
  forceFile(path: string): Promise<void>;
  /**
   * Removes the name of one file from its folder. Never a folder, and
   * nothing in one. A link is removed as a link, and what it leads to is
   * left. The system may keep the bytes until every program has closed the
   * file.
   */
  remove(path: string): Promise<void>;
  /**
   * Removes one folder, which must be empty. Nothing in a folder is ever
   * removed with it. Where a link to a folder cannot be removed as a file,
   * as on Windows, this removes the link and leaves what it leads to.
   */
  removeFolder(path: string): Promise<void>;
  /**
   * Forces a folder to disk where the system can do that. On Windows, with
   * the file operations Node offers, a folder can be opened and cannot be
   * forced: that one refusal of forcing is passed over there. Every other
   * failure is a failure, on every system: of opening the folder, of
   * forcing it, and of closing it afterwards.
   */
  forceFolder(path: string): Promise<void>;
}

/** Whether a failure has the given code. */
export function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

/** How Windows refuses to force a folder that it has opened. */
const UNFORCEABLE = 'EPERM';

/** What these helpers need of an open file. */
interface Opened {
  write(
    bytes: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Writes every byte from the start of a new file, however few the file
 * takes at a time. A file that takes none, or says it took more than it
 * was given, is a failure: writing would never end, or nothing says where.
 */
export async function writeWhole(file: Pick<Opened, 'write'>, bytes: Uint8Array): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await file.write(bytes, written, bytes.length - written, written);
    if (
      !Number.isSafeInteger(bytesWritten) ||
      bytesWritten <= 0 ||
      bytesWritten > bytes.length - written
    ) {
      throw new Error('the file took no bytes');
    }
    written += bytesWritten;
  }
}

/**
 * Forces a folder that was opened. On Windows that is refused, and this one
 * refusal is passed over there. Every other failure is a failure.
 */
export async function forceOpened(folder: Pick<Opened, 'sync'>, platform: string): Promise<void> {
  try {
    await folder.sync();
  } catch (error) {
    // What this leaves open is stated where the store says what a power
    // cut can undo.
    if (platform !== 'win32' || !hasCode(error, UNFORCEABLE)) {
      throw error;
    }
  }
}

/**
 * Does the work and then closes the file. When the work failed, that is
 * the failure that is told, and one of closing is not told over it. When
 * the work was done, a failure of closing is told.
 */
export async function closing(
  file: Pick<Opened, 'close'>,
  work: () => Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
  await file.close();
}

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
    await closing(handle, async () => {
      await writeWhole(handle, bytes);
      await handle.sync();
    });
  },
  openNew(path) {
    return openJournalFile(path, 'create');
  },
  async forceFile(path) {
    // Opened for writing as well: Windows forces only a file opened so.
    const handle = await open(path, 'r+');
    await closing(handle, () => handle.sync());
  },
  async remove(path) {
    await unlink(path);
  },
  async removeFolder(path) {
    await rmdir(path);
  },
  async forceFolder(path) {
    // A folder that cannot be opened is a failure on every system.
    const handle = await open(path, 'r');
    await closing(handle, () => forceOpened(handle, process.platform));
  },
};
