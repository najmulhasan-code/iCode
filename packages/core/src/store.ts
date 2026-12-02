import { randomBytes } from 'node:crypto';
import { Journal, type JournalLine, readJournal } from './journal.js';
import { type SessionReading, readSession, turnEndBody } from './sessionRecords.js';
import { type StoreFiles, hasCode } from './storeFiles.js';
import {
  type Deletion,
  type Row,
  type SeenJournal,
  type StoreHeader,
  continuable,
  continuation,
  decide,
  deletionOf,
  deletionRecord,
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
//
// Every folder of the store on the way to a file must be a folder. A link
// in its place is never gone through: what is behind it is not the store's.
// So each folder below the root is asked what it is, from the generation
// down, before anything in it is read or made. The root is given by whoever
// uses the store, and is taken as it is.
//
// Asking and then reading are two steps. A program that puts a link where
// a folder or a file was, between the two, is gone through. The store is
// for programs that work together, and does not defend against one that
// does not: that would need every file to be reached from an open folder,
// which these file operations do not offer.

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

/** Something was given that the store does not take: it would lead outside the store. */
export class StoreRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreRefusal';
  }
}

/** All saved chats were removed since: the generation is gone, or a higher one exists. */
export class StoreRemoved extends Error {
  constructor() {
    super('all saved chats were removed');
    this.name = 'StoreRemoved';
  }
}

/**
 * Where a folder of the store must be, something else is: a file, a link,
 * or a folder that cannot be read as one. The store does not go on, and
 * changes nothing there.
 */
export class StoreDamaged extends Error {
  constructor(path: string) {
    super(`the store holds something that is no folder of its own: ${path}`);
    this.name = 'StoreDamaged';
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

/** How often the generations are looked for again when one goes meanwhile, before giving up. */
const SCANS = 16;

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
    // Taken once: what is checked is what is used, whatever the object that
    // was given answers when it is asked again. The root is taken as it is.
    const { files, root, workspace, app, now, newId } = options;
    if (typeof workspace !== 'string' || !WORKSPACE.test(workspace)) {
      throw new StoreRefusal('a workspace is named by 64 hexadecimal digits');
    }
    this.#files = files;
    this.#root = root;
    this.#workspace = workspace;
    this.#app = app;
    this.#now = now ?? Date.now;
    this.#newId = newId ?? (() => randomBytes(16).toString('hex'));
  }

  #folder(generation: number, ...parts: readonly string[]): string {
    return join(this.#root, String(generation), this.#workspace, ...parts);
  }

  /**
   * The present generation: the highest folder of the root whose name is a
   * whole number, or nothing when there is none yet. A file or a link with
   * such a name is no generation.
   */
  async #present(): Promise<number | undefined> {
    return (await this.#generations()).at(-1);
  }

  /**
   * Every generation that is there, lowest first.
   *
   * A generation that was listed and is gone when it is asked what it is
   * was removed in between, and that is done only once a higher one is
   * there. The names that were listed may not hold that higher one, so the
   * root is listed anew: to pass the missing one over would take an older
   * generation, of which something is left, for the present one.
   *
   * @throws Error when the generations change every time they are looked for.
   */
  async #generations(): Promise<number[]> {
    for (let scan = 0; scan < SCANS; scan += 1) {
      const generations: number[] = [];
      let changed = false;
      for (const name of await this.#files.list(this.#root)) {
        const generation = Number(name);
        if (!GENERATION.test(name) || !Number.isSafeInteger(generation)) {
          continue;
        }
        const kind = await this.#files.kind(join(this.#root, name));
        if (kind === undefined) {
          changed = true;
          break;
        }
        // A file or a link with such a name is no generation.
        if (kind === 'folder') {
          generations.push(generation);
        }
      }
      if (!changed) {
        return generations.sort((one, other) => one - other);
      }
    }
    throw new Error('the generations of the store change every time they are looked for');
  }

  /**
   * The present generation. Where nothing was saved yet it is 1, and no
   * folder is made for it: reading changes nothing on the disk.
   */
  async generation(): Promise<number> {
    return (await this.#present()) ?? 1;
  }

  /**
   * Makes a folder that may exist already. What exists there must be a
   * folder: a file or a link with its name is not gone through.
   */
  async #make(path: string): Promise<void> {
    try {
      await this.#files.makeFolder(path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) {
        throw error;
      }
      if ((await this.#files.kind(path)) !== 'folder') {
        throw new StoreDamaged(path);
      }
    }
  }

  /**
   * The generation a new chat is made in, with the folders of this
   * workspace in it, made as far as they are not there.
   *
   * @throws StoreRemoved when the generation is gone meanwhile.
   * @throws StoreDamaged when something that is no folder stands in the way.
   */
  async #prepare(): Promise<number> {
    let generation = await this.#present();
    if (generation === undefined) {
      // The first one. Another process may make it at the same moment, and
      // then it is the same generation.
      await this.#make(join(this.#root, '1'));
      generation = 1;
    }
    try {
      await this.#make(this.#folder(generation));
      await this.#make(this.#folder(generation, JOURNALS));
      await this.#make(this.#folder(generation, DELETED));
    } catch (error) {
      throw gone(error);
    }
    return generation;
  }

  /**
   * Starts a new chat: a folder of its own, its journal with a header, and
   * the marker. The journal is open and belongs to this process.
   *
   * When a step before the marker fails, the folder stays without one and
   * counts for nothing; it keeps its id from being used again. When a step
   * after the marker fails, which is forcing its folder once more and the
   * last look at the generation, the start is told as failed though the
   * chat counts:
   * it holds no turn, nobody writes to it, and it is in no list.
   *
   * A chat started at the moment at which all saved chats are removed is
   * removed with them. That is found out here when the new generation is
   * there before the start ends, and is then told as removed. When it comes
   * a moment later, whoever writes the chat finds out by asking whether
   * the chat is still there.
   *
   * @throws StoreRemoved when all saved chats were removed meanwhile.
   * @throws StoreDamaged when something that is no folder stands in the way.
   * @throws JournalStopped when the new file could not be written or forced to disk.
   * @throws Error as the disk gives it, when a folder or the marker could not be made or forced.
   */
  async create(): Promise<{ ref: ChatRef; journal: Journal }> {
    const generation = await this.#prepare();
    return this.#begin(generation, (id) => ({ file: id, lineage: [], start: 0 }), []);
  }

  /**
   * Makes a journal in a folder of its own in `generation`, with the header
   * `header` gives for its new id and with `lines` after it, and makes it
   * count. The folders of the workspace are known to be there.
   */
  async #begin(
    generation: number,
    header: (id: string) => StoreHeader,
    lines: readonly JournalLine[],
  ): Promise<{ ref: ChatRef; journal: Journal }> {
    const id = await this.#reserve(this.#folder(generation, JOURNALS));
    const folder = this.#folder(generation, JOURNALS, id);
    // Made before the file is, so that a header that cannot be made leaves
    // nothing behind but the folder.
    const body = storeHeaderBody({
      ...header(id),
      ...(this.#app === undefined ? {} : { app: this.#app }),
      at: this.#now(),
    });
    let file;
    try {
      file = await this.#files.openNew(join(folder, JOURNAL));
    } catch (error) {
      throw gone(error);
    }
    let journal: Journal;
    try {
      journal = await Journal.create(file, body, lines);
      await this.#publish(generation, JOURNALS, id);
      if ((await this.#present()) !== generation) {
        throw new StoreRemoved();
      }
    } catch (error) {
      await file.close().catch(() => undefined);
      throw gone(error);
    }
    return { ref: { generation, workspace: this.#workspace, id }, journal };
  }

  /**
   * Goes on with a chat in a new file. A process writes only to files it
   * made, so a chat that another run wrote is copied: the new file starts
   * with the lines of the old one, chained anew, and the old one is left as
   * it is. The answer is the new chat, open and owned by this process, or
   * why the chat cannot be gone on with. A chat that holds no turn is in no
   * list, and is answered as not found.
   *
   * What is judged is what is copied: both come from one reading of the
   * source. Lines its writer adds afterwards are not in the copy; if it
   * does add one, the source is a chat of its own again and both are in
   * the list. A turn that is open at the end of the source is closed in the
   * copy, and is never sent again by itself.
   *
   * The new file counts from the moment its marker is there, which is
   * before this returns and so before a line of its own is added to it.
   * From then on the source is out of the list.
   *
   * When a step before the marker fails, the source is as it was and still
   * in the list. When a step after the marker fails, which is forcing its
   * folder once more and the last look at the generation, this fails though
   * the copy counts: it is whole, it stands in the list in place of the source, and
   * nobody holds it. Whoever asked reads the list again and goes on from
   * the chat that is there.
   *
   * A deletion of the source that is made while this runs is not seen by
   * it. The copy is then a chat of its own: a deletion takes the one file
   * it names. It is in the list, and can be deleted too.
   *
   * @throws StoreRefusal when the name is of another workspace, or is not the name of a chat.
   * @throws StoreRemoved when all saved chats were removed meanwhile.
   * @throws StoreDamaged when a file or a link stands where a folder of the store must be.
   * @throws JournalStopped when the new file could not be written or forced to disk.
   * @throws Error as the disk gives it, when a folder or the marker could not be made or forced.
   */
  async continue(
    ref: ChatRef,
  ): Promise<
    | { readonly ref: ChatRef; readonly journal: Journal }
    | { readonly why: 'removed' | 'not-found' | 'damaged' | 'newer' | 'deleted' | 'stopped' }
    | { readonly why: 'lineage-full' }
    | { readonly why: 'continued'; readonly by: readonly ChatRef[] }
  > {
    const { generation, id } = this.#named(ref);
    const seen = await this.read();
    // A name of another generation is never looked up in the present one.
    if (seen.generation !== generation) {
      return { why: 'removed' };
    }
    const journals = await this.#within(generation, JOURNALS);
    const found = seen.journals.find((journal) => journal.id === id);
    // Asked again just before it is read, as when one chat is read: a link
    // with the name of a chat is not gone through.
    const bytes =
      journals !== undefined &&
      found !== undefined &&
      (await this.#files.kind(join(journals, id))) === 'folder'
        ? await this.#bytes(join(journals, id, JOURNAL)).catch(() => undefined)
        : undefined;
    if (bytes === undefined) {
      // All saved chats may have been removed since the workspace was read.
      if ((await this.#present()) !== generation) {
        return { why: 'removed' };
      }
      // Not among the journals with a marker, or its journal is gone or
      // cannot be read.
      return { why: found === undefined ? 'not-found' : 'damaged' };
    }
    // This reading is the one that is copied. The chat is judged by it, in
    // place of what the reading of the workspace found a moment before.
    const reading = readJournal(bytes);
    const source = seeJournal(id, reading);
    const verdict = continuable(
      id,
      seen.journals.map((journal) => (journal.id === id ? source : journal)),
      seen.deletions,
    );
    // A chat without a turn is in no list. A copy of it would hold no turn
    // either, hide nothing, and only leave a folder behind.
    if (!('why' in verdict) && verdict.turns === 0) {
      return { why: 'not-found' };
    }
    if ('why' in verdict) {
      return verdict.why === 'continued'
        ? {
            why: 'continued',
            by: verdict.by.map((other) => ({ generation, workspace: this.#workspace, id: other })),
          }
        : verdict;
    }
    // The id of the new file is known only once its folder is made, so the
    // header gets it then.
    const made = continuation('0'.repeat(32), id, reading);
    if ('why' in made) {
      return made;
    }
    return this.#begin(generation, (file) => ({ ...made.header, file }), made.lines);
  }

  /**
   * Deletes a chat that is in the list. It makes the record of the deletion
   * in a folder of its own, forced to disk, and then the marker. The record
   * names this one file, with the lineage its header has in the reading
   * taken here; a file that cannot be used is deleted by a record without
   * a lineage.
   *
   * From the moment the marker is there the chat is out of the list for
   * every reader. When this fails and the marker is not there, nothing is
   * deleted. When it fails and the marker is there, the deletion holds: in
   * forcing or closing the marker, in forcing its folder once more, or in
   * the last look at the generation.
   *
   * Nothing is removed from the disk here: that is done apart, and a
   * deletion holds whether or not it succeeds. Whoever owns the journal of
   * the chat stops its turn and closes it before asking for this.
   *
   * The answer says why nothing was deleted when the name is of another
   * generation than the present one, or names no row of the list: a chat
   * that is not there, holds no turn, was deleted already, or was
   * continued elsewhere.
   *
   * @throws StoreRefusal when the name is of another workspace, or is not the name of a chat.
   * @throws StoreRemoved when all saved chats were removed meanwhile.
   * @throws StoreDamaged when a file or a link stands where a folder of the store must be.
   * @throws Error as the disk gives it, when the folder, the record or the marker could not be made or forced.
   */
  async delete(
    ref: ChatRef,
  ): Promise<{ readonly deleted: true } | { readonly why: 'removed' | 'not-found' }> {
    const { generation, id } = this.#named(ref);
    const seen = await this.read();
    // A name of another generation is never looked up in the present one.
    if (seen.generation !== generation) {
      return { why: 'removed' };
    }
    const deletion = deletionOf(id, seen.journals, seen.deletions, this.#now());
    if (deletion === undefined) {
      return { why: 'not-found' };
    }
    const record = new TextEncoder().encode(JSON.stringify(deletionRecord(deletion)));
    try {
      const container = await this.#within(generation, DELETED);
      if (container === undefined) {
        // A row was read a moment ago, so its workspace had this folder.
        throw new StoreRemoved();
      }
      const folder = await this.#reserve(container);
      await this.#files.writeNew(join(container, folder, RECORD), record);
      await this.#publish(generation, DELETED, folder);
      if ((await this.#present()) !== generation) {
        throw new StoreRemoved();
      }
    } catch (error) {
      throw gone(error);
    }
    return { deleted: true };
  }

  /**
   * Removes from the disk what deleted chats no longer need, and says which
   * files it emptied and which it could not. A deletion holds whether or
   * not this succeeds. A file whose journal or marker is still there after
   * a failure is tried again when this is asked again, as it is at every
   * start; when only the last forcing of its folder failed, both are gone
   * and nothing is left to try.
   *
   * A file is emptied when it is sound and sealed, and either it is deleted
   * or a deletion has it in its lineage where it ends: an older file of a
   * deleted chat, which nothing in the list needs, since every chat that
   * was continued from it holds its own copy. A deleted file that is not
   * sealed is emptied only when it is named in `closed`: the journals this
   * process made, has stopped writing to and has closed, each by its whole
   * name. A name of another generation than the one that is read says
   * nothing here: an id is unique within its generation only, and the file
   * with that id now may be one that another window is writing. Any other
   * file that is not sealed may still be written by its window, and stays.
   *
   * Each file is read once more just before, and is emptied only when that
   * reading says the same. Its journal is removed first and its marker
   * after, so that a failure in between leaves a folder that holds no chat
   * and is finished here the next time. The folder stays: it keeps its id
   * from being used again. The records of deletions stay too.
   *
   * @throws StoreRefusal when a name is of another workspace, or is not the name of a chat.
   * @throws StoreDamaged when a file or a link stands where a folder of the store must be.
   */
  async clean(
    closed: readonly ChatRef[] = [],
  ): Promise<{ readonly removed: readonly string[]; readonly failed: readonly string[] }> {
    // Each name is taken once, before anything is read.
    const names = closed.map((ref) => this.#named(ref));
    const seen = await this.read();
    const mine = new Set(
      names.filter((name) => name.generation === seen.generation).map((name) => name.id),
    );
    const removed: string[] = [];
    const failed: string[] = [];
    const container = await this.#within(seen.generation, JOURNALS);
    if (container === undefined) {
      return { removed, failed };
    }
    const may = (id: string, journals: readonly SeenJournal[]): boolean => {
      const decided = decide(journals, seen.deletions);
      return decided.removable.has(id) || (decided.deleted.has(id) && mine.has(id));
    };
    for (const { id } of seen.journals) {
      const folder = join(container, id);
      try {
        if ((await this.#files.kind(folder)) !== 'folder') {
          continue;
        }
        // A marker without a journal: what an earlier removal left behind.
        const emptied = (await this.#files.kind(join(folder, JOURNAL))) === undefined;
        if (!emptied) {
          if (!may(id, seen.journals)) {
            continue;
          }
          // Read once more just before: it is emptied by this reading.
          const now = await this.#see(seen.generation, id);
          if (
            !may(
              id,
              seen.journals.map((journal) => (journal.id === id ? now : journal)),
            )
          ) {
            continue;
          }
          await this.#files.remove(join(folder, JOURNAL)).catch(missing);
          await this.#files.forceFolder(folder);
        }
        await this.#files.remove(join(folder, READY)).catch(missing);
        await this.#files.forceFolder(folder);
        removed.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { removed, failed };
  }

  /**
   * Removes all saved chats: of every workspace of this root. It makes the
   * folder of the next generation and forces the root to disk. From the
   * moment that folder is there, nothing in a lower generation counts for
   * any reader, and every name of a chat that was given out before is of a
   * generation that is gone. When the folder exists already, another
   * window is doing the same, and both go on.
   *
   * Then the lower generations are removed from the disk, as `sweep` does.
   * What could not be removed is named, and is tried again at the next
   * start: the removal holds regardless.
   *
   * @throws StoreRefusal at the highest number a generation can have.
   * @throws StoreDamaged when a file or a link has the name of the next generation.
   * @throws Error as the disk gives it, when the folder could not be made or the root not forced.
   */
  async removeAll(): Promise<{ readonly generation: number; readonly left: readonly number[] }> {
    // Where nothing was saved yet, the first generation counts as the
    // present one: a chat started in it at this moment is removed as well.
    const generation = ((await this.#present()) ?? 1) + 1;
    if (!Number.isSafeInteger(generation)) {
      throw new StoreRefusal('there is no generation after the highest whole number');
    }
    await this.#make(join(this.#root, String(generation)));
    await this.#files.forceFolder(this.#root);
    return { generation, left: await this.sweep() };
  }

  /**
   * Removes every generation below the present one from the disk, with all
   * that is in it, whoever made it. Each is removed by its path as it was
   * found here. The answer names the generations of which something is
   * left: a file that could not be removed, or one that another process
   * made there in the same moment. They are tried again when this is asked
   * again, as it is at every start.
   *
   * A link is removed as a link, and what it leads to is left.
   */
  async sweep(): Promise<readonly number[]> {
    const left: number[] = [];
    for (const generation of (await this.#generations()).slice(0, -1)) {
      try {
        await this.#removeTree(join(this.#root, String(generation)));
      } catch {
        left.push(generation);
      }
    }
    return left;
  }

  /** Removes a folder with all that is in it. What is gone already is passed over. */
  async #removeTree(path: string): Promise<void> {
    let names: readonly string[];
    try {
      names = await this.#files.list(path);
    } catch (error) {
      missing(error);
      return;
    }
    for (const name of names) {
      const child = join(path, name);
      const kind = await this.#files.kind(child);
      if (kind === 'folder') {
        await this.#removeTree(child);
      } else if (kind === 'link') {
        // A link to a folder is removed as a folder on some systems.
        await this.#files
          .remove(child)
          .catch(missing)
          .catch(() => this.#files.removeFolder(child).catch(missing));
      } else if (kind !== undefined) {
        await this.#files.remove(child).catch(missing);
      }
    }
    await this.#files.removeFolder(path).catch(missing);
  }

  /**
   * The name of a chat, taken once: what is checked is what is used,
   * whatever the object that was given answers when it is asked again.
   *
   * @throws StoreRefusal when it is of another workspace, or is not the name of a chat.
   */
  #named(ref: ChatRef): { generation: number; id: string } {
    const { generation, workspace, id } = ref;
    if (workspace !== this.#workspace || !isStoreId(id)) {
      throw new StoreRefusal('a chat of another workspace, or one that is named by no id');
    }
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new StoreRefusal('a chat is named with a generation that is no whole number from 1');
    }
    return { generation, id };
  }

  /**
   * A folder of this workspace in a generation, when every folder of the
   * store down to it is there and is a folder. Nothing when one of them is
   * not there.
   *
   * @throws StoreDamaged when one of them is a file or a link.
   */
  async #within(generation: number, name: string): Promise<string | undefined> {
    for (const path of [
      join(this.#root, String(generation)),
      this.#folder(generation),
      this.#folder(generation, name),
    ]) {
      const kind = await this.#files.kind(path);
      if (kind === undefined) {
        return undefined;
      }
      if (kind !== 'folder') {
        throw new StoreDamaged(path);
      }
    }
    return this.#folder(generation, name);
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
        if (!hasCode(error, 'EEXIST')) {
          throw gone(error);
        }
      }
    }
    throw new StoreRefusal('no new id could be found that is not in use');
  }

  /**
   * Makes what is in the folder `id` of a container count. First every
   * folder on the way to it is forced to disk, from the root down, and then
   * the folder itself: so everything the marker rests on is forced before
   * the marker is made. Then the marker, and the folder once more for it.
   *
   * The whole way is forced each time, also where this process made none
   * of its folders. Another process may have made one a moment ago and not
   * forced it yet, and a marker must not rest on that. A folder is forced
   * where the system can do that.
   */
  async #publish(generation: number, container: string, id: string): Promise<void> {
    const folder = this.#folder(generation, container, id);
    for (const path of [
      this.#root,
      join(this.#root, String(generation)),
      this.#folder(generation),
      this.#folder(generation, container),
      folder,
    ]) {
      await this.#files.forceFolder(path);
    }
    await this.#files.writeNew(join(folder, READY), new Uint8Array());
    await this.#files.forceFolder(folder);
  }

  /**
   * The folders in `parent` that have the name of an id, are folders, and
   * hold a marker that is a file. `parent` is known to be a folder of the
   * store.
   *
   * When one of them cannot be asked what it is, the reading fails: nothing
   * says then whether a chat or a deletion is there.
   */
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

  /** The bytes of a file that must be a file and no link, or nothing when it is not there or is neither. */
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

  /**
   * What one journal folder holds. Its marker is known to be there. A
   * journal that is not there, is no file, or cannot be read just now,
   * because another program holds it or it may not be read, is one file
   * that cannot be used: it does not cost the list its other rows.
   */
  async #see(generation: number, id: string): Promise<SeenJournal> {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.#bytes(this.#folder(generation, JOURNALS, id, JOURNAL));
    } catch {
      return { id, state: 'damaged', reason: 'the journal could not be read' };
    }
    return bytes === undefined
      ? { id, state: 'damaged', reason: 'the journal is not there, or is no file' }
      : seeJournal(id, readJournal(bytes));
  }

  /**
   * Reads the present generation of this workspace: every journal whose
   * marker is there, one file in memory at a time, and then every deletion
   * whose marker is there. The journals are read first, so that a deletion
   * made before a journal that is seen is seen too. Where nothing was saved
   * yet, there is nothing, and the disk is not asked further.
   *
   * A deletion whose record is not whole and valid counts for nothing. One
   * whose record cannot be read, or is no file though its marker is there,
   * fails the reading: to pass it over would bring a deleted chat back
   * into the list.
   *
   * @throws StoreDamaged when a file or a link stands where a folder of the
   *   store or the record of a deletion must be.
   */
  async read(): Promise<StoreReading> {
    const generation = await this.#present();
    const journals: SeenJournal[] = [];
    if (generation === undefined) {
      return { generation: 1, journals, deletions: [] };
    }
    const journalsIn = await this.#within(generation, JOURNALS);
    for (const id of journalsIn === undefined ? [] : await this.#ready(journalsIn)) {
      journals.push(await this.#see(generation, id));
    }
    return { generation, journals, deletions: await this.#deletions(generation) };
  }

  /**
   * Every deletion of this workspace in a generation whose marker is there
   * and whose record is whole and valid.
   *
   * @throws StoreDamaged when a file or a link stands where a folder of the
   *   store or the record of a deletion must be.
   */
  async #deletions(generation: number): Promise<Deletion[]> {
    const deletions: Deletion[] = [];
    const container = await this.#within(generation, DELETED);
    for (const id of container === undefined ? [] : await this.#ready(container)) {
      const path = join(container ?? '', id, RECORD);
      if ((await this.#files.kind(path)) !== 'file') {
        throw new StoreDamaged(path);
      }
      const deletion = readRecord(await this.#files.read(path));
      if (deletion !== undefined) {
        deletions.push(deletion);
      }
    }
    return deletions;
  }

  /**
   * Whether a chat that this process writes is still there. It is gone
   * when a deletion names its file, or when its generation is no longer
   * the present one: then all saved chats were removed. A deletion of a
   * chat it was continued from does not touch it.
   *
   * Writing to a file that was removed succeeds, so success alone does not
   * tell its writer that the chat is still there. Whoever writes a chat
   * asks this before the start of a turn, before a turn is told as saved,
   * and from time to time while nothing happens. The answer is of the
   * moment it was read: a deletion can still come just after it. When this
   * fails, nothing is known, and a turn must not be told as saved.
   *
   * @throws StoreRefusal when the name is of another workspace, or is not the name of a chat.
   * @throws StoreDamaged when a file or a link stands where a folder of the store must be.
   */
  async stillThere(
    ref: ChatRef,
  ): Promise<{ readonly there: true } | { readonly why: 'removed' | 'deleted' }> {
    const { generation, id } = this.#named(ref);
    if ((await this.#present()) !== generation) {
      return { why: 'removed' };
    }
    const deletions = await this.#deletions(generation);
    if (deletions.some((deletion) => deletion.file === id)) {
      return { why: 'deleted' };
    }
    // Asked once more before it is said to be there: when all saved chats
    // were removed while the deletions were read, their records went with
    // the rest, and to find none of them says nothing.
    return (await this.#present()) === generation ? { there: true } : { why: 'removed' };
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
   * session, or a reason: its name is of another generation than the
   * present one, as it is after all chats were removed; it is not there; or
   * it cannot be read.
   *
   * The session holds the provider's blocks, which whoever goes on with the
   * chat needs. Only its display may leave the core, and seeing to that is
   * the business of whoever hands it on.
   *
   * It says nothing of whether the chat is deleted or continued elsewhere:
   * that is asked of a reading of the whole workspace.
   *
   * @throws StoreRefusal when the name is of another workspace, or is not the name of a chat.
   * @throws StoreDamaged when a file or a link stands where a folder of the store must be.
   */
  async session(
    ref: ChatRef,
  ): Promise<SessionReading | { readonly why: 'removed' | 'not-found' | 'damaged' | 'newer' }> {
    const { generation, id } = this.#named(ref);
    // A name of another generation is never looked up in the present one.
    const present = await this.#present();
    if (generation !== (present ?? 1)) {
      return { why: 'removed' };
    }
    const journals = present === undefined ? undefined : await this.#within(present, JOURNALS);
    if (journals === undefined) {
      return { why: 'not-found' };
    }
    const folder = join(journals, id);
    // The folder itself must be a folder, as in the list: a link with the
    // name of a chat is not gone through.
    if (
      (await this.#files.kind(folder)) !== 'folder' ||
      (await this.#files.kind(join(folder, READY))) !== 'file'
    ) {
      return { why: 'not-found' };
    }
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.#bytes(join(folder, JOURNAL));
    } catch {
      return { why: 'damaged' };
    }
    if (bytes === undefined) {
      return { why: 'damaged' };
    }
    const reading = readJournal(bytes);
    const seen = seeJournal(id, reading);
    if (seen.state !== 'sound') {
      return { why: seen.state };
    }
    const session = readSession(reading.records);
    return typeof session === 'string' ? { why: 'damaged' } : session;
  }
}

/**
 * Ends a journal that this process made and will write no more: a turn
 * that is still open is ended as interrupted, the line that seals the file
 * is written, and the file is closed. A sealed file is final. Only then
 * may another process remove it once its chat is deleted, and a chat
 * continued from it is known to hold all it ever held.
 *
 * A journal that is final already, sealed or with saving stopped, is only
 * closed. The file is closed also when a line could not be written or
 * forced to disk, and that failure is told. Whether the seal is in the
 * file is then not known: a line is written before it is forced, so one
 * whose forcing failed may be there.
 *
 * Whoever asks has stopped what adds lines and has waited for every line
 * it added: what the journal holds is judged as it is at this call. When
 * it knows more of a turn that is open, such as the text that had come, it
 * ends that turn itself before asking. The journal must not be closed yet.
 *
 * @throws JournalStopped when a line could not be written or forced to disk.
 */
export async function sealJournal(journal: Journal): Promise<void> {
  try {
    const { final, openTurn } = journal.state;
    if (!final) {
      if (openTurn !== undefined) {
        await journal.append(
          'turn-end',
          turnEndBody({ turn: openTurn, outcome: 'interrupted', why: 'core-stopped' }),
        );
      }
      await journal.append('sealed', {});
    }
  } catch (error) {
    await journal.close().catch(() => undefined);
    throw error;
  }
  await journal.close();
}

/**
 * A failure as the store tells it: one that says a folder is not there
 * means that its generation is gone, since no folder of the store is ever
 * removed without its generation.
 */
function gone(error: unknown): unknown {
  return hasCode(error, 'ENOENT') ? new StoreRemoved() : error;
}

/** Passes over a file that is not there: another process removed it already. */
function missing(error: unknown): void {
  if (!hasCode(error, 'ENOENT')) {
    throw error;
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
