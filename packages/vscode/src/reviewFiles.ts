import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

/** The scheme of what files held before a reply, as a review shows them. */
export const REVIEW_SCHEME = 'icode-before';

/** How many earlier files are read from the engine at once. */
const READS_AT_ONCE = 3;

const ENDED = 'this review has ended';

/** One earlier file a review may read, and the chat it belongs to. */
export interface ReviewEntry {
  /** The reply the file belongs to: its files go when its changes are discarded. */
  readonly owner: string;
  readonly size: number;
  /** Reads what the file held before the reply, from the engine. */
  readonly read: () => Promise<Uint8Array>;
  /** Told once when reading failed, with the engine's words. */
  readonly failed?: (why: string) => void;
}

/**
 * What files held before a reply, read-only, for the editor's diff. A file
 * is named by its path and a random id that maps, in this window's memory
 * only, to what may be read: nothing of the chat is in its address, so a
 * tab the editor opens again after a restart reads nothing. Nothing is kept of what was
 * read: each read asks the engine, which checks again that the reply's
 * changes are still the ones shown.
 */
export class ReviewFiles implements vscode.FileSystemProvider {
  readonly #entries = new Map<string, ReviewEntry>();
  readonly #changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  #reading = 0;
  readonly #waiting: (() => void)[] = [];

  /** Never fires: what a file held before a reply does not change. */
  readonly onDidChangeFile = this.#changes.event;

  /**
   * The address of an earlier file, readable while its entry stays: the
   * path of the file now, so the editor sees one file changed, not one
   * renamed, with the random id after it.
   */
  issue(file: vscode.Uri, entry: ReviewEntry): vscode.Uri {
    const id = randomBytes(16).toString('hex');
    this.#entries.set(id, entry);
    return file.with({ scheme: REVIEW_SCHEME, query: id, fragment: '' });
  }

  /** Lets go of every earlier file of a conversation: none is read from then on. */
  drop(owner: string): void {
    for (const [id, entry] of this.#entries) {
      if (entry.owner === owner) {
        this.#entries.delete(id);
      }
    }
  }

  #entryOf(uri: vscode.Uri): ReviewEntry {
    const id = uri.query;
    const entry = this.#entries.get(id);
    if (uri.scheme !== REVIEW_SCHEME || entry === undefined) {
      throw vscode.FileSystemError.Unavailable(ENDED);
    }
    return entry;
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const { size } = this.#entryOf(uri);
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 0,
      size,
      permissions: vscode.FilePermission.Readonly,
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const entry = this.#entryOf(uri);
    // A read that ends hands its place to the next that waits, so no more
    // than the most ever run at once.
    if (this.#reading >= READS_AT_ONCE) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#reading += 1;
    }
    try {
      // Let go of while it waited: nothing is read.
      if (this.#entryOf(uri) !== entry) {
        throw vscode.FileSystemError.Unavailable(ENDED);
      }
      let bytes: Uint8Array;
      try {
        bytes = await entry.read();
      } catch (error) {
        const why = error instanceof Error ? error.message : 'it could not be read';
        entry.failed?.(why);
        throw vscode.FileSystemError.Unavailable(why);
      }
      // Let go of while it was read: what was read is not given.
      if (this.#entryOf(uri) !== entry) {
        throw vscode.FileSystemError.Unavailable(ENDED);
      }
      return bytes;
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) {
        this.#reading -= 1;
      } else {
        next();
      }
    }
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  readDirectory(): [string, vscode.FileType][] {
    throw vscode.FileSystemError.NoPermissions();
  }

  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions();
  }

  writeFile(): void {
    throw vscode.FileSystemError.NoPermissions();
  }

  delete(): void {
    throw vscode.FileSystemError.NoPermissions();
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions();
  }
}
