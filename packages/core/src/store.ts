import { randomBytes } from 'node:crypto';
import { Journal, readJournal } from './journal.js';
import { type SessionReading, readSession } from './sessionRecords.js';
import { type StoreFiles, hasCode } from './storeFiles.js';
import {
  type Deletion,
  type Row,
  type SeenJournal,
  decide,
  isStoreId,
  readDeletion,
  seeJournal,
  storeHeaderBody,
} from './storeRules.js';

// The store on disk: where saved chats are, how one is started, and how
// they are read. The rules that decide what is in the list are in
// storeRules.ts; this module reads the files and asks them.
//
//   <root>/<generation>/<workspace>/journals/<id>/journal.jsonl
//   <root>/<generation>/<workspace>/journals/<id>/ready
//   <root>/<generation>/<workspace>/deleted/<id>/record.json
//   <root>/<generation>/<workspace>/deleted/<id>/ready
//
// No file is shared between processes. A process writes only into folders
// it made in this run, and it makes every folder in one step that fails if
// the folder exists. Nothing is given a new name, so nothing can be
// replaced. A folder is never made together with its parents, so nothing
// can be made inside a generation that is gone.
//
// A journal or a deletion counts for a reader only when the file `ready`
// is beside it. Its maker makes that file after the journal or the record
// has been forced to disk. So a marker says that what is beside it was
// forced before the marker was made, and it says nothing more: where a
// folder cannot be forced to disk, a power cut just after can take the
// marker, or the whole folder, away again.

const JOURNAL = 'journal.jsonl';
const RECORD = 'record.json';
const READY = 'ready';
const JOURNALS = 'journals';
const DELETED = 'deleted';

/**
 * A generation: a whole number from 1, written without a sign or leading
 * zeros. Whether it is a number that can be counted with is asked apart.
 */
const GENERATION = /^[1-9][0-9]*$/;
/** A workspace: the hash of its identity, 64 hexadecimal digits. */
const WORKSPACE = /^[0-9a-f]{64}$/;

/**
 * A saved chat is named by three things together. An id is unique within
 * its generation only, so an id alone names nothing.
 */
export interface ChatRef {
  readonly generation: number;
  readonly workspace: string;
  readonly id: string;
}

/** A path was given that the store does not take: it would lead outside the store. */
export class StoreRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreRefusal';
  }
}

/** All saved chats were removed since: the generation is gone or a higher one exists. */
export class StoreRemoved extends Error {
  constructor() {
    super('all saved chats were removed');
    this.name = 'StoreRemoved';
  }
}

export interface StoreOptions {
  readonly files: StoreFiles;
  /** The folder of the store. It must exist. */
  readonly root: string;
  /** The hash of the identity of the workspace: 64 hexadecimal digits. */
  readonly workspace: string;
  /** The version of iCode, for the headers of the files it makes. */
  readonly app?: string;
  /** The time, in milliseconds since 1970. */
  readonly now?: () => number;
  /** A new id: 32 hexadecimal digits from the system's random source. */
  readonly newId?: () => string;
}

/** What one reading of a workspace found. The journals were read before the deletions. */
export interface StoreReading {
  readonly generation: number;
  readonly journals: readonly SeenJournal[];
  readonly deletions: readonly Deletion[];
}

/** A row of the list, with the name of its chat. */
export type ListedRow = Row & { readonly ref: ChatRef };

const join = (...parts: readonly string[]): string => parts.join('/');

/** How often a new id is taken again when its folder exists, before giving up. */
const ID_TRIES = 8;

export class Store {
  readonly #files: StoreFiles;
  readonly #root: string;
  readonly #workspace: string;
  readonly #app: string | undefined;
  readonly #now: () => number;
  readonly #newId: () => string;

  /** @throws StoreRefusal when the workspace is not named by a hash. */
  constructor(options: StoreOptions) {
    if (!WORKSPACE.test(options.workspace)) {
      throw new StoreRefusal('a workspace is named by 64 hexadecimal digits');
    }
    this.#files = options.files;
    this.#root = options.root;
    this.#workspace = options.workspace;
    this.#app = options.app;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? (() => randomBytes(16).toString('hex'));
  }

  #folder(generation: number, ...parts: readonly string[]): string {
    return join(this.#root, String(generation), this.#workspace, ...parts);
  }

  /** The generations that are there: the folders of the root whose names are whole numbers. */
  async #generations(): Promise<number[]> {
    const found: number[] = [];
    for (const name of await this.#files.list(this.#root)) {
      const generation = Number(name);
      if (
        GENERATION.test(name) &&
        Number.isSafeInteger(generation) &&
        (await this.#files.kind(join(this.#root, name))) === 'folder'
      ) {
        found.push(generation);
      }
    }
    return found;
  }

  /**
   * The present generation: the highest one there is. When there is none,
   * the first one is made; when another process makes it at the same
   * moment, that is the same generation.
   */
  async generation(): Promise<number> {
    const found = await this.#generations();
    if (found.length > 0) {
      return Math.max(...found);
    }
    await this.#make(join(this.#root, '1'));
    return 1;
  }

  /** Makes a folder that may exist already. */
  async #make(path: string): Promise<void> {
    try {
      await this.#files.makeFolder(path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) {
        throw error;
      }
    }
  }

  /**
   * Makes the folders of this workspace in a generation, as far as they are
   * not there.
   *
   * @throws StoreRemoved when the generation is gone.
   */
  async #prepare(generation: number): Promise<void> {
    try {
      await this.#make(this.#folder(generation));
      await this.#make(this.#folder(generation, JOURNALS));
      await this.#make(this.#folder(generation, DELETED));
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        throw new StoreRemoved();
      }
      throw error;
    }
  }

  /**
   * Starts a new chat: a folder of its own, its journal with a header, and
   * the marker. The journal is open and belongs to this process.
   *
   * When a step fails, the folder stays without a marker and counts for
   * nothing; it keeps its id from being used again.
   *
   * @throws StoreRemoved when all saved chats were removed meanwhile.
   */
  async create(): Promise<{ ref: ChatRef; journal: Journal }> {
    const generation = await this.generation();
    await this.#prepare(generation);
    const id = await this.#reserve(this.#folder(generation, JOURNALS));
    const folder = this.#folder(generation, JOURNALS, id);
    const file = await this.#files.openNew(join(folder, JOURNAL));
    let journal: Journal;
    try {
      journal = await Journal.create(
        file,
        storeHeaderBody({
          file: id,
          lineage: [],
          start: 0,
          ...(this.#app === undefined ? {} : { app: this.#app }),
          at: this.#now(),
        }),
      );
      await this.#publish(folder, this.#folder(generation, JOURNALS));
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
    return { ref: { generation, workspace: this.#workspace, id }, journal };
  }

  /**
   * Makes a folder with a new id in `parent`, in one step that fails if it
   * exists. Then another id is taken: an existing folder is never used.
   */
  async #reserve(parent: string): Promise<string> {
    for (let attempt = 0; attempt < ID_TRIES; attempt += 1) {
      const id = this.#newId();
      if (!isStoreId(id)) {
        throw new StoreRefusal('a new id is not 32 hexadecimal digits');
      }
      try {
        await this.#files.makeFolder(join(parent, id));
        return id;
      } catch (error) {
        if (hasCode(error, 'ENOENT')) {
          throw new StoreRemoved();
        }
        if (!hasCode(error, 'EEXIST')) {
          throw error;
        }
      }
    }
    throw new StoreRefusal('no new id could be found that is not in use');
  }

  /**
   * Makes what is in a folder count: the marker, made after everything
   * beside it was forced to disk, and then the folders, where the system
   * can force a folder.
   */
  async #publish(folder: string, parent: string): Promise<void> {
    await this.#files.forceFolder(folder);
    await this.#files.writeNew(join(folder, READY), new Uint8Array());
    await this.#files.forceFolder(folder);
    await this.#files.forceFolder(parent);
  }

  /** The folders in `parent` that have the name of an id, are folders, and hold a marker that is a file. */
  async #ready(parent: string): Promise<string[]> {
    let names: readonly string[];
    try {
      names = await this.#files.list(parent);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return [];
      }
      throw error;
    }
    const ready: string[] = [];
    for (const name of [...names].sort()) {
      if (
        isStoreId(name) &&
        (await this.#files.kind(join(parent, name))) === 'folder' &&
        (await this.#files.kind(join(parent, name, READY))) === 'file'
      ) {
        ready.push(name);
      }
    }
    return ready;
  }

  /** The bytes of a file that must be a file and no link, or nothing. */
  async #bytes(path: string): Promise<Uint8Array | undefined> {
    try {
      return (await this.#files.kind(path)) === 'file' ? await this.#files.read(path) : undefined;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) {
        return undefined;
      }
      throw error;
    }
  }

  /** What one journal folder holds. Its marker is known to be there. */
  async #see(generation: number, id: string): Promise<SeenJournal> {
    const bytes = await this.#bytes(this.#folder(generation, JOURNALS, id, JOURNAL));
    return bytes === undefined
      ? { id, state: 'damaged', reason: 'the journal is not there, or is no file' }
      : seeJournal(id, readJournal(bytes));
  }

  /**
   * Reads the present generation of this workspace: every journal whose
   * marker is there, one file in memory at a time, and then every deletion
   * whose marker is there. The journals are read first, so that a deletion
   * made before a journal that is seen is seen too. A deletion that is not
   * whole and valid counts for nothing.
   */
  async read(): Promise<StoreReading> {
    const generation = await this.generation();
    const journals: SeenJournal[] = [];
    for (const id of await this.#ready(this.#folder(generation, JOURNALS))) {
      journals.push(await this.#see(generation, id));
    }
    const deletions: Deletion[] = [];
    for (const id of await this.#ready(this.#folder(generation, DELETED))) {
      const bytes = await this.#bytes(this.#folder(generation, DELETED, id, RECORD));
      const deletion = bytes === undefined ? undefined : readRecord(bytes);
      if (deletion !== undefined) {
        deletions.push(deletion);
      }
    }
    return { generation, journals, deletions };
  }

  /** The list of chats: the rows the rules give for one reading, each with the name of its chat. */
  async list(): Promise<readonly ListedRow[]> {
    const reading = await this.read();
    return decide(reading.journals, reading.deletions).rows.map((row) => ({
      ...row,
      ref: { generation: reading.generation, workspace: this.#workspace, id: row.id },
    }));
  }

  /**
   * Reads one chat whole, to show it or to go on from it. The answer is the
   * session, or a reason: all chats were removed since the chat was named,
   * it is not there, or it cannot be read.
   *
   * It says nothing of whether the chat is deleted or continued elsewhere:
   * that is asked of a reading of the whole workspace.
   */
  async session(
    ref: ChatRef,
  ): Promise<SessionReading | { readonly why: 'removed' | 'not-found' | 'damaged' | 'newer' }> {
    if (ref.workspace !== this.#workspace || !isStoreId(ref.id)) {
      throw new StoreRefusal('a chat of another workspace, or one that is named by no id');
    }
    // A name of a lower generation is never looked up in the present one.
    if (ref.generation !== (await this.generation())) {
      return { why: 'removed' };
    }
    const folder = this.#folder(ref.generation, JOURNALS, ref.id);
    if ((await this.#files.kind(join(folder, READY))) !== 'file') {
      return { why: 'not-found' };
    }
    const bytes = await this.#bytes(join(folder, JOURNAL));
    if (bytes === undefined) {
      return { why: 'damaged' };
    }
    const reading = readJournal(bytes);
    const seen = seeJournal(ref.id, reading);
    if (seen.state !== 'sound') {
      return { why: seen.state };
    }
    const session = readSession(reading.records);
    return typeof session === 'string' ? { why: 'damaged' } : session;
  }
}

/** The deletion a record holds, or nothing when it is not whole and valid. */
function readRecord(bytes: Uint8Array): Deletion | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  const deletion = readDeletion(value);
  return typeof deletion === 'string' ? undefined : deletion;
}
