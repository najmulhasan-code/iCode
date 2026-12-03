import type { JournalFile } from '../journal.js';
import type { PathKind, StoreFiles } from '../storeFiles.js';

/** A failure with a code, as the file system gives them. */
function failure(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

type Entry =
  | { kind: 'folder' }
  /** A link, with the bytes of the file it leads to when it leads to one. */
  | { kind: 'link'; bytes?: Uint8Array }
  | { kind: 'file'; bytes: Uint8Array; forced: Uint8Array };

/** The name of an operation and the path it is done on. */
export type Step = `${keyof StoreFiles | 'write' | 'sync' | 'close'} ${string}`;

/**
 * A disk in memory, for tests of the store. Folders and files behave as the
 * store needs them to: a folder or a file that must not exist is refused
 * when it does, and nothing is made in a folder that is not there.
 *
 * `before` is called ahead of every operation with its name and path. A
 * test fails an operation by throwing there, and plays another process in
 * between two steps of the first by doing its work there.
 */
export class MemoryFiles implements StoreFiles {
  readonly entries = new Map<string, Entry>();
  /** Every operation that was begun, in order. */
  readonly log: Step[] = [];
  before: (step: Step) => void | Promise<void> = () => undefined;

  /** @param folders Folders that are there from the start, such as the root. */
  constructor(...folders: readonly string[]) {
    for (const folder of folders) {
      this.entries.set(folder, { kind: 'folder' });
    }
  }

  async #begin(step: Step): Promise<void> {
    this.log.push(step);
    await this.before(step);
  }

  #parent(path: string): void {
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (this.entries.get(parent)?.kind !== 'folder') {
      throw failure('ENOENT', path);
    }
  }

  /** The bytes of a file, for a test to look at or to spoil. */
  bytes(path: string): Uint8Array | undefined {
    const entry = this.entries.get(path);
    return entry?.kind === 'file' ? entry.bytes : undefined;
  }

  /** Puts a file there as if it had been written and forced long ago. Its folder must be there. */
  put(path: string, bytes: Uint8Array): void {
    this.#parent(path);
    this.entries.set(path, { kind: 'file', bytes, forced: bytes });
  }

  /** Removes a path and everything in it, as another process might. */
  removeTree(path: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) {
        this.entries.delete(key);
      }
    }
  }

  /** The paths that are there, sorted, each with a slash at its end when it is a folder. */
  paths(): string[] {
    return [...this.entries]
      .map(([path, entry]) => (entry.kind === 'folder' ? `${path}/` : path))
      .sort();
  }

  async makeFolder(path: string): Promise<void> {
    await this.#begin(`makeFolder ${path}`);
    this.#parent(path);
    if (this.entries.has(path)) {
      throw failure('EEXIST', path);
    }
    this.entries.set(path, { kind: 'folder' });
  }

  async list(path: string): Promise<readonly string[]> {
    await this.#begin(`list ${path}`);
    if (this.entries.get(path)?.kind !== 'folder') {
      throw failure('ENOENT', path);
    }
    const names = new Set<string>();
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${path}/`)) {
        names.add(key.slice(path.length + 1).split('/')[0] ?? '');
      }
    }
    return [...names];
  }

  async kind(path: string): Promise<PathKind | undefined> {
    await this.#begin(`kind ${path}`);
    return this.entries.get(path)?.kind;
  }

  async read(path: string): Promise<Uint8Array> {
    await this.#begin(`read ${path}`);
    const entry = this.entries.get(path);
    // Reading follows a link, as a real disk does: whoever must not follow
    // one has to ask what the path leads to first.
    if ((entry?.kind !== 'file' && entry?.kind !== 'link') || entry.bytes === undefined) {
      throw failure('ENOENT', path);
    }
    return entry.bytes;
  }

  async writeNew(path: string, bytes: Uint8Array): Promise<void> {
    await this.#begin(`writeNew ${path}`);
    this.#parent(path);
    if (this.entries.has(path)) {
      throw failure('EEXIST', path);
    }
    this.entries.set(path, { kind: 'file', bytes, forced: bytes });
  }

  async openNew(path: string): Promise<JournalFile> {
    await this.#begin(`openNew ${path}`);
    this.#parent(path);
    if (this.entries.has(path)) {
      throw failure('EEXIST', path);
    }
    const entry: Entry = { kind: 'file', bytes: new Uint8Array(), forced: new Uint8Array() };
    this.entries.set(path, entry);
    return {
      size: () => Promise.resolve(entry.bytes.length),
      read: (position, length) => Promise.resolve(entry.bytes.slice(position, position + length)),
      write: async (bytes, position) => {
        await this.#begin(`write ${path}`);
        const grown = new Uint8Array(Math.max(entry.bytes.length, position + bytes.length));
        grown.set(entry.bytes);
        grown.set(bytes, position);
        entry.bytes = grown;
        return bytes.length;
      },
      sync: async () => {
        await this.#begin(`sync ${path}`);
        entry.forced = entry.bytes;
      },
      truncate: (length) => {
        entry.bytes = entry.bytes.slice(0, length);
        return Promise.resolve();
      },
      close: async () => {
        await this.#begin(`close ${path}`);
      },
    };
  }

  async remove(path: string): Promise<void> {
    await this.#begin(`remove ${path}`);
    const entry = this.entries.get(path);
    if (entry === undefined) {
      throw failure('ENOENT', path);
    }
    if (entry.kind === 'folder') {
      throw failure('EPERM', path);
    }
    this.entries.delete(path);
  }

  async removeFolder(path: string): Promise<void> {
    await this.#begin(`removeFolder ${path}`);
    const entry = this.entries.get(path);
    if (entry === undefined) {
      throw failure('ENOENT', path);
    }
    if (entry.kind === 'file') {
      throw failure('ENOTDIR', path);
    }
    if ([...this.entries.keys()].some((key) => key.startsWith(`${path}/`))) {
      throw failure('ENOTEMPTY', path);
    }
    this.entries.delete(path);
  }

  async forceFile(path: string): Promise<void> {
    await this.#begin(`forceFile ${path}`);
    const entry = this.entries.get(path);
    if (entry?.kind !== 'file') {
      throw failure('ENOENT', path);
    }
    entry.forced = entry.bytes;
  }

  async forceFolder(path: string): Promise<void> {
    await this.#begin(`forceFolder ${path}`);
  }
}
