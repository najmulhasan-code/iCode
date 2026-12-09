import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { type StorageRefusal, StorageRefused, checkedRoot, inside, itself } from './storage.js';

// The database of saved chats: where it is, and whether it may be used.
//
// One file, `chats.db`, in the folder `saved-chats` inside the storage
// folder that the extension host gives once. SQLite comes with the runtime
// the core runs on, so nothing is installed for it; a runtime without it,
// or with a version that has a known fault, means that chats are not
// saved, and never that another store is used in its place.
//
// A file that is there is looked at before it is written to. One that is
// not iCode's, or is of a newer iCode, is not changed in its main file.
// Only a store that is ours or new is opened for writing.

/** The folder of the database inside the folder that is given. */
export const CHATS_FOLDER = 'saved-chats';
/** The file of the database. */
export const CHATS_FILE = 'chats.db';
/** Marks a database as iCode's: the letters "iCod" as a number. */
export const APPLICATION_ID = 0x69436f64;
/** The version of the schema this code makes and reads. */
export const SCHEMA_VERSION = 1;
/**
 * The oldest SQLite the store is used with. Earlier ones can damage a
 * database that several connections write to in WAL mode.
 */
export const MIN_SQLITE: readonly [number, number, number] = [3, 51, 3];

/** How long a write waits for another connection, in milliseconds. */
const BUSY_MS = 250;
/** How often a file that is not identified yet is looked at again. */
const LOOKS = 5;

const SCHEMA = `
create table meta (
  key text primary key,
  value any not null
) strict, without rowid;

create table chat (
  id text primary key check (length(id) = 32 and id not glob '*[^0-9a-f]*'),
  epoch integer not null check (epoch >= 1),
  workspace text not null check (length(workspace) = 64 and workspace not glob '*[^0-9a-f]*'),
  created_at integer not null,
  revision integer not null check (revision >= 0),
  count integer not null check (count >= 1),
  head text not null check (length(head) = 16 and head not glob '*[^0-9a-f]*'),
  turn_token text check (turn_token is null or length(turn_token) = 32),
  turn_number integer check (turn_number is null or turn_number >= 0),
  deleted_at integer,
  ended text,
  branch_of text,
  branch_count integer check (branch_count is null or branch_count >= 1),
  first text check (first is null or length(first) <= 200),
  turns integer not null check (turns >= 0),
  last_at integer not null,
  check ((turn_token is null) = (turn_number is null)),
  check ((branch_of is null) = (branch_count is null))
) strict, without rowid;

create table record (
  chat text not null references chat (id),
  seq integer not null check (seq >= 0),
  line blob not null,
  primary key (chat, seq)
) strict, without rowid;

create table receipt (
  op text primary key check (length(op) = 32 and op not glob '*[^0-9a-f]*'),
  kind text not null,
  chat text,
  fingerprint text not null,
  outcome text not null,
  at integer not null
) strict, without rowid;

create index chat_list on chat (epoch, workspace, deleted_at, last_at desc, id);
`;

/** The part of the runtime's SQLite module that is used here. */
export interface SqliteModule {
  readonly DatabaseSync: typeof DatabaseSync;
}

export interface ChatDbOptions {
  /** The storage folder of the extension, as the extension host gives it. */
  readonly root: string;
  /** The system whose form of a path counts. By default the one this runs on. */
  readonly platform?: string;
  /** Loads the SQLite of the runtime. Replaced in tests. */
  readonly loadSqlite?: () => Promise<SqliteModule>;
  /** Waits before a file that is not identified yet is looked at again. */
  readonly pause?: () => Promise<void>;
  /** Forces a folder to disk. Replaced in tests. */
  readonly forceFolder?: (path: string) => Promise<void>;
}

/** An open database of saved chats. */
export interface ChatDb {
  readonly db: DatabaseSync;
  /** Made once when the database was made. Tells one database from a restored or replaced one. */
  readonly databaseId: string;
  close(): void;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** What SQLite says of a failure, when it is one of its own. */
function sqliteCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' ? code : undefined;
}

/** The primary result codes of SQLite that are told apart here. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * A failure of opening or reading the database, as a refusal. Only what
 * SQLite itself calls damage is told as damage. A database held by another
 * connection is busy. Anything else, such as a file that cannot be opened
 * or a full disk, is a failure of the disk with its code.
 *
 * `unread` says what a file that is no database at all is told as: one that
 * was never found to be iCode's is not ours.
 */
function refused(error: unknown, unread: StorageRefusal = 'store-damaged'): StorageRefused {
  if (error instanceof StorageRefused) {
    return error;
  }
  const code = sqliteCode(error);
  if (code === undefined) {
    return new StorageRefused('failed', codeOf(error));
  }
  const primary = code & 0xff;
  if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) {
    return new StorageRefused('store-busy');
  }
  if (primary === SQLITE_NOTADB) {
    return new StorageRefused(unread);
  }
  return primary === SQLITE_CORRUPT
    ? new StorageRefused('store-damaged')
    : new StorageRefused('failed', `SQLITE_${String(primary)}`);
}

/**
 * Everything the schema of a database holds: every object, of whatever
 * name, with its kind and the text that made it. Nothing is left out by
 * its name, so nothing can hide behind one.
 */
function shape(db: DatabaseSync): string {
  return JSON.stringify(
    db.prepare('select type, name, tbl_name, sql from sqlite_schema order by name, type').all(),
  );
}

/** The schema of a database that holds nothing at all. */
const EMPTY = '[]';

/** The schema a store of this version has, as this runtime writes it down. */
function expectedShape(sqlite: SqliteModule): string {
  const fresh = new sqlite.DatabaseSync(':memory:');
  try {
    fresh.exec(SCHEMA);
    return shape(fresh);
  } finally {
    fresh.close();
  }
}

function atLeast(version: string, least: readonly number[]): boolean {
  const parts = version.split('.').map((part) => Number(part));
  for (const [place, wanted] of least.entries()) {
    const have = parts[place] ?? 0;
    if (!Number.isInteger(have)) {
      return false;
    }
    if (have !== wanted) {
      return have > wanted;
    }
  }
  return true;
}

/** One number a pragma answers. */
function pragma(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`pragma ${name}`).get();
  return row === undefined ? undefined : Object.values(row)[0];
}

/** What kind of thing a path leads to, a link told as a link. */
async function kindOf(path: string): Promise<'file' | 'folder' | 'other' | undefined> {
  try {
    const found = await lstat(path);
    if (found.isSymbolicLink()) {
      return 'other';
    }
    return found.isDirectory() ? 'folder' : found.isFile() ? 'file' : 'other';
  } catch (error) {
    if (codeOf(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/**
 * Loads the SQLite of the runtime and asks it its version, without
 * touching any store.
 *
 * @throws StorageRefused when there is none, or it is too old to be used.
 */
async function capable(load: () => Promise<SqliteModule>): Promise<SqliteModule> {
  let sqlite: SqliteModule;
  let version: unknown;
  try {
    sqlite = await load();
    const probe = new sqlite.DatabaseSync(':memory:');
    try {
      version = probe.prepare('select sqlite_version() as version').get()?.version;
    } finally {
      probe.close();
    }
  } catch {
    throw new StorageRefused('sqlite-unavailable');
  }
  if (typeof version !== 'string' || !atLeast(version, MIN_SQLITE)) {
    throw new StorageRefused('sqlite-too-old');
  }
  return sqlite;
}

/**
 * Looks at a database file that is there, without opening it for writing:
 * whether it is iCode's, and of a version this code reads.
 *
 * A file without a byte, and a database that says nothing of itself and
 * holds no object at all, hold nothing: they go on to be made into a store,
 * where that is found once more inside the transaction that makes it. A
 * database that says nothing of itself and holds something is looked at
 * again a few times, since another engine may be making it at this moment,
 * and is then refused.
 *
 * @throws StorageRefused when it is another program's, newer, held for too long, or stays unidentified.
 */
async function identify(
  sqlite: SqliteModule,
  path: string,
  pause: () => Promise<void>,
): Promise<void> {
  for (let look = 0; ; look += 1) {
    if ((await lstat(path)).size === 0) {
      return;
    }
    let busy: StorageRefused | undefined;
    try {
      const db = new sqlite.DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
      try {
        const application = pragma(db, 'application_id');
        const version = pragma(db, 'user_version');
        if (application === APPLICATION_ID) {
          if (typeof version !== 'number' || version > SCHEMA_VERSION) {
            throw new StorageRefused('store-newer');
          }
          return;
        }
        if (application !== 0) {
          throw new StorageRefused('store-not-ours');
        }
        if (shape(db) === EMPTY) {
          return;
        }
      } finally {
        db.close();
      }
    } catch (error) {
      const why = refused(error, 'store-not-ours');
      if (why.why !== 'store-busy') {
        throw why;
      }
      busy = why;
    }
    if (look >= LOOKS) {
      throw busy ?? new StorageRefused('store-unidentified');
    }
    await pause();
  }
}

/**
 * Makes a store of a database that holds nothing, or confirms that the
 * database is a store of this version, whole. Done in one transaction that
 * no other connection writes beside, with the identity and the schema read
 * once more inside it, so that two engines starting at once make one store
 * between them.
 *
 * A store is confirmed by its whole schema: every object with its kind and
 * the text that made it must be what this version makes. A table of the
 * right name and another form is damage.
 *
 * @throws StorageRefused when the database turns out to be another's, newer or not whole.
 */
function establish(sqlite: SqliteModule, db: DatabaseSync): string {
  db.exec('begin immediate');
  try {
    const application = pragma(db, 'application_id');
    const version = pragma(db, 'user_version');
    const found = shape(db);
    if (application === 0 && found === EMPTY) {
      db.exec(SCHEMA);
      const databaseId = randomBytes(16).toString('hex');
      const put = db.prepare('insert into meta (key, value) values (?, ?)');
      put.run('database', databaseId);
      put.run('epoch', 1);
      db.exec(`pragma application_id = ${String(APPLICATION_ID)}`);
      db.exec(`pragma user_version = ${String(SCHEMA_VERSION)}`);
      db.exec('commit');
      return databaseId;
    }
    if (application !== APPLICATION_ID) {
      throw new StorageRefused(application === 0 ? 'store-unidentified' : 'store-not-ours');
    }
    if (typeof version !== 'number' || version > SCHEMA_VERSION) {
      throw new StorageRefused('store-newer');
    }
    const whole = version === SCHEMA_VERSION && found === expectedShape(sqlite);
    const databaseId = whole ? readMeta(db, 'database') : undefined;
    const epoch = whole ? readMeta(db, 'epoch') : undefined;
    if (
      typeof databaseId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(databaseId) ||
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch < 1
    ) {
      throw new StorageRefused('store-damaged');
    }
    db.exec('commit');
    return databaseId;
  } catch (error) {
    try {
      db.exec('rollback');
    } catch {
      // The first failure is the one that is told.
    }
    throw error;
  }
}

function readMeta(db: DatabaseSync, key: string): unknown {
  return db.prepare('select value from meta where key = ?').get(key)?.value;
}

/**
 * Opens the database of saved chats in the folder `saved-chats` inside the
 * given one, making it when it is not there.
 *
 * The given folder must be there and be a folder: the engine does not make
 * it. The database file and the two files SQLite keeps beside it must be
 * files where they exist, and no links. A database that is another
 * program's or of a newer iCode is refused with its main file unchanged.
 *
 * The connection that is given writes in WAL mode, forces every commit to
 * disk, and enforces the references between its tables.
 *
 * @throws StorageRefused with the reason, which names no path.
 */
/**
 * Forces a folder to disk. Windows refuses to force a folder it has
 * opened, and that one refusal is passed over there.
 */
async function forceFolder(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } catch (error) {
    if (process.platform !== 'win32' || codeOf(error) !== 'EPERM') {
      throw error;
    }
  } finally {
    await handle.close();
  }
}

export async function openChatDb(options: ChatDbOptions): Promise<ChatDb> {
  const sqlite = await capable(options.loadSqlite ?? (() => import('node:sqlite')));
  const given = checkedRoot(options.root, options.platform ?? process.platform);
  const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const home = inside(given, CHATS_FOLDER);
  const path = inside(home, CHATS_FILE);
  let db: DatabaseSync | undefined;
  try {
    if ((await kindOf(itself(given))) !== 'folder') {
      throw new StorageRefused('root-not-a-folder');
    }
    const made = await mkdir(home, { mode: 0o700 }).then(
      () => true,
      (error: unknown) => {
        if (codeOf(error) !== 'EEXIST') {
          throw error;
        }
        return false;
      },
    );
    if ((await kindOf(home)) !== 'folder') {
      throw new StorageRefused('store-not-a-folder');
    }
    if (made) {
      // The new folder is in the given one for good only once that is
      // forced: a power cut could otherwise take it, and every chat in it.
      await (options.forceFolder ?? forceFolder)(itself(given));
    }
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      const kind = await kindOf(file);
      if (kind !== undefined && kind !== 'file') {
        throw new StorageRefused('store-not-a-file');
      }
    }
    if ((await kindOf(path)) === 'file') {
      await identify(sqlite, path, pause);
    }
    db = new sqlite.DatabaseSync(path, { timeout: BUSY_MS, enableForeignKeyConstraints: true });
    // Made in the journal mode a new file has, so that a stop in the middle
    // leaves a file that holds nothing. WAL comes after.
    const databaseId = establish(sqlite, db);
    const mode = pragma(db, 'journal_mode = wal');
    db.exec('pragma synchronous = full');
    if (mode !== 'wal' || pragma(db, 'synchronous') !== 2 || pragma(db, 'foreign_keys') !== 1) {
      throw new StorageRefused('store-settings');
    }
    const open = db;
    return {
      db: open,
      databaseId,
      close: () => {
        open.close();
      },
    };
  } catch (error) {
    try {
      db?.close();
    } catch {
      // The first failure is the one that is told.
    }
    throw refused(error);
  }
}
