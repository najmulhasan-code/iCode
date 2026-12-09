import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APPLICATION_ID,
  CHATS_FILE,
  CHATS_FOLDER,
  type ChatDb,
  MIN_SQLITE,
  SCHEMA_VERSION,
  type SqliteModule,
  openChatDb,
} from './chatDb.js';
import { type StorageRefusal, StorageRefused } from './storage.js';

/** The SQLite of the runtime the tests run on, when it has one. */
const sqlite: SqliteModule | undefined = await import('node:sqlite').then(
  (module) => module as SqliteModule,
  () => undefined,
);
const version = ((): string => {
  if (sqlite === undefined) {
    return '0';
  }
  const probe = new sqlite.DatabaseSync(':memory:');
  try {
    return String(probe.prepare('select sqlite_version() as version').get()?.version);
  } finally {
    probe.close();
  }
})();
const numbers = version.split('.').map(Number);
/** Whether this runtime has the SQLite the store needs. The runtime VS Code ships has. */
const supported =
  MIN_SQLITE.map((least, place) => Math.sign((numbers[place] ?? 0) - least)).find(
    (sign) => sign !== 0,
  ) !== -1;

const folders: string[] = [];
const opened: ChatDb[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) {
    try {
      db.close();
    } catch {
      // Closed by the test already.
    }
  }
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true });
  }
});
async function temporary(): Promise<string> {
  const made = await mkdtemp(join(tmpdir(), 'icode-chatdb-'));
  folders.push(made);
  return made;
}
async function open(root: string, more: Partial<Parameters<typeof openChatDb>[0]> = {}) {
  const db = await openChatDb({ root, pause: () => Promise.resolve(), ...more });
  opened.push(db);
  return db;
}
/** The reason a refusal gives. */
async function refusal(opening: Promise<unknown>): Promise<StorageRefusal | undefined> {
  try {
    await opening;
    return undefined;
  } catch (error) {
    if (error instanceof StorageRefused) {
      return error.why;
    }
    throw error;
  }
}
const fileOf = (root: string) => join(root, CHATS_FOLDER, CHATS_FILE);
const digest = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
/** A database of some program at the place of the store. */
async function foreign(root: string, sql: string): Promise<string> {
  if (sqlite === undefined) {
    throw new Error('no SQLite');
  }
  await mkdir(join(root, CHATS_FOLDER));
  const db = new sqlite.DatabaseSync(fileOf(root));
  db.exec(sql);
  db.close();
  return digest(fileOf(root));
}

describe('the SQLite of the runtime', () => {
  it('is the one the store needs wherever that is required, so that no suite is skipped unseen', () => {
    // Set where the checks must run on a supporting runtime, as on GitHub.
    if (process.env.ICODE_REQUIRE_SQLITE === '1') {
      expect({ node: process.versions.node, sqlite: version, supported }).toMatchObject({
        supported: true,
      });
    }
  });

  it('turns saving off when the runtime has none, and makes nothing', async () => {
    const root = await temporary();

    expect(
      await refusal(
        openChatDb({ root, loadSqlite: () => Promise.reject(new Error('no such module')) }),
      ),
    ).toBe('sqlite-unavailable');
    expect(await readdir(root)).toEqual([]);
  });

  it.each(['3.51.2', '3.47.2', '3.9.0', 'unknown'])(
    'turns saving off when its SQLite is %s, and makes nothing',
    async (old) => {
      const root = await temporary();
      const loadSqlite = () =>
        Promise.resolve({
          DatabaseSync: class {
            prepare() {
              return { get: () => ({ version: old }) };
            }
            close() {
              // Nothing to close.
            }
          },
        } as unknown as SqliteModule);

      expect(await refusal(openChatDb({ root, loadSqlite }))).toBe('sqlite-too-old');
      expect(await readdir(root)).toEqual([]);
    },
  );

  it('refuses a folder that is no whole path before it asks the disk anything', async () => {
    expect(await refusal(openChatDb({ root: 'relative/path', platform: 'linux' }))).toBe(
      sqlite === undefined
        ? 'sqlite-unavailable'
        : supported
          ? 'root-not-absolute'
          : 'sqlite-too-old',
    );
  });
});

describe.skipIf(!supported)('opening the database of saved chats', () => {
  it('forces the given folder once it has made the folder of the chats in it, and only then', async () => {
    const root = await temporary();
    const forced: string[] = [];
    const forceFolder = (path: string) => {
      forced.push(path);
      return Promise.resolve();
    };

    (await open(root, { forceFolder })).close();
    (await open(root, { forceFolder })).close();

    expect(forced).toEqual([root.replaceAll('\\', '/')]);
  });

  it('makes the folder and a database that says it is of iCode, in WAL mode', async () => {
    const root = await temporary();

    const { db, databaseId } = await open(root);

    expect(databaseId).toMatch(/^[0-9a-f]{32}$/);
    expect(db.prepare('pragma application_id').get()).toEqual({ application_id: APPLICATION_ID });
    expect(db.prepare('pragma user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(db.prepare('pragma journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('pragma synchronous').get()).toEqual({ synchronous: 2 });
    expect(db.prepare('pragma foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(
      db
        .prepare("select name from sqlite_schema where name not like 'sqlite_%' order by name")
        .all()
        .map((row) => row.name),
    ).toEqual(['chat', 'chat_list', 'meta', 'receipt', 'record']);
    expect(db.prepare('select key, value from meta order by key').all()).toEqual([
      { key: 'database', value: databaseId },
      { key: 'epoch', value: 1 },
    ]);
  });

  it('finds the same database again, and makes no second one', async () => {
    const root = await temporary();
    const first = await open(root);
    first.close();

    const again = await open(root);

    expect(again.databaseId).toBe(first.databaseId);
    expect(again.db.prepare('select count(*) as rows from meta').get()).toEqual({ rows: 2 });
  });

  it('gives two engines that start at once one database between them', async () => {
    const root = await temporary();

    const [one, other] = await Promise.all([open(root), open(root)]);

    expect(one.databaseId).toBe(other.databaseId);
    // Each has a connection of its own, and each sees what the other writes.
    one.db.prepare("insert into meta (key, value) values ('seen', 1)").run();
    expect(other.db.prepare("select value from meta where key = 'seen'").get()).toEqual({
      value: 1,
    });
  });

  it('makes a store of a file without a byte, as a start that stopped at once leaves it', async () => {
    const root = await temporary();
    await mkdir(join(root, CHATS_FOLDER));
    await writeFile(fileOf(root), '');

    const { databaseId } = await open(root);

    expect(databaseId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('makes a store after a start that stopped before it had finished making one', async () => {
    const root = await temporary();
    await mkdir(join(root, CHATS_FOLDER));
    if (sqlite === undefined) {
      throw new Error('no SQLite');
    }
    // An engine that began, and stopped before its one transaction ended.
    const stopped = new sqlite.DatabaseSync(fileOf(root));
    stopped.exec('begin immediate; create table meta (key text primary key, value any) strict');
    stopped.close();

    const { db } = await open(root);

    expect(db.prepare('select count(*) as rows from meta').get()).toEqual({ rows: 2 });
  });

  it('enforces what the schema says of a chat', async () => {
    const { db } = await open(await temporary());
    const insert = (values: Record<string, string | number | null>) => {
      const row: Record<string, string | number | null> = {
        id: 'a'.repeat(32),
        epoch: 1,
        workspace: 'b'.repeat(64),
        created_at: 0,
        revision: 0,
        count: 1,
        head: 'c'.repeat(16),
        turn_token: null,
        turn_number: null,
        turns: 0,
        last_at: 0,
        ...values,
      };
      const keys = Object.keys(row);
      db.prepare(`insert into chat (${keys.join()}) values (${keys.map(() => '?').join()})`).run(
        ...Object.values<string | number | null>(row),
      );
    };

    for (const wrong of [
      { id: 'A'.repeat(32) },
      { id: 'a'.repeat(31) },
      { workspace: 'b'.repeat(63) },
      { head: 'z'.repeat(16) },
      { epoch: 0 },
      { revision: -1 },
      { count: 0 },
      { turns: -1 },
      // A token without the number of its turn, and the other way round.
      { turn_token: 'd'.repeat(32) },
      { turn_number: 0 },
      { branch_of: 'e'.repeat(32) },
      { first: 'x'.repeat(201) },
      { revision: 'text' },
    ]) {
      expect(() => {
        insert(wrong);
      }, JSON.stringify(wrong)).toThrow();
    }
    insert({});
    // A record must be of a chat that is there.
    expect(() =>
      db
        .prepare('insert into record (chat, seq, line) values (?, 0, ?)')
        .run('f'.repeat(32), new Uint8Array(1)),
    ).toThrow();
    db.prepare('insert into record (chat, seq, line) values (?, 0, ?)').run(
      'a'.repeat(32),
      new Uint8Array(1),
    );
  });

  it.each<[string, string, StorageRefusal]>([
    ['of another program', 'pragma application_id = 7; create table t (x)', 'store-not-ours'],
    [
      'of a newer iCode',
      `pragma application_id = ${String(APPLICATION_ID)}; pragma user_version = ${String(SCHEMA_VERSION + 1)}; create table t (x)`,
      'store-newer',
    ],
    ['that holds tables and says nothing of itself', 'create table t (x)', 'store-unidentified'],
    [
      'that says it is of iCode and lacks its tables',
      `pragma application_id = ${String(APPLICATION_ID)}; pragma user_version = ${String(SCHEMA_VERSION)}; create table meta (key text primary key, value any) strict`,
      'store-damaged',
    ],
  ])('refuses a database %s, and does not change its file', async (_name, sql, why) => {
    const root = await temporary();
    const before = await foreign(root, sql);

    expect(await refusal(open(root))).toBe(why);

    expect(await digest(fileOf(root))).toBe(before);
  });

  it.each([
    [
      'sqliteXother',
      'create table sqliteXother (secret text); insert into sqliteXother values (1)',
    ],
    ['sqlite', 'create table sqlite (secret text)'],
    ['a view', 'create view seen as select 1 as one'],
  ])('takes no database that holds %s for one that holds nothing', async (_name, sql) => {
    const root = await temporary();
    const before = await foreign(root, sql);

    expect(await refusal(open(root))).toBe('store-unidentified');

    expect(await digest(fileOf(root))).toBe(before);
  });

  it('makes a store of a database that holds no object and says nothing of itself', async () => {
    const root = await temporary();
    // A file with bytes in it, and nothing in its schema.
    await foreign(root, 'create table gone (x); drop table gone');

    const { databaseId } = await open(root);

    expect(databaseId).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each<[string, string]>([
    [
      'a table of the right name and another form',
      'drop table record; create table record (anything text)',
    ],
    ['a table in place of the index', 'drop index chat_list; create table chat_list (x)'],
    ['an index on other columns', 'drop index chat_list; create index chat_list on chat (id)'],
    [
      'a table without its reference',
      `drop table record; create table record (chat text not null, seq integer not null check (seq >= 0), line blob not null, primary key (chat, seq)) strict, without rowid`,
    ],
    ['a table more', 'create table more (x)'],
    ['a trigger', 'create trigger meddle after insert on chat begin select 1; end'],
  ])('refuses a store of iCode with %s as damaged, and does not change it', async (_name, sql) => {
    const root = await temporary();
    (await open(root)).close();
    opened.length = 0;
    if (sqlite === undefined) {
      throw new Error('no SQLite');
    }
    const meddler = new sqlite.DatabaseSync(fileOf(root));
    meddler.exec(sql);
    meddler.exec('pragma wal_checkpoint(truncate)');
    meddler.close();
    const before = await digest(fileOf(root));

    expect(await refusal(open(root))).toBe('store-damaged');

    expect(await digest(fileOf(root))).toBe(before);
  });

  it.each<[string, number, StorageRefusal, string | undefined]>([
    ['cannot be opened', 14, 'failed', 'SQLITE_14'],
    ['cannot be read from the disk', 10 | (1 << 8), 'failed', 'SQLITE_10'],
    ['is damaged, said with an extended code', 11 | (1 << 8), 'store-damaged', undefined],
    ['is held all the time it is looked at', 5, 'store-busy', undefined],
    ['is held, said with an extended code', 5 | (2 << 8), 'store-busy', undefined],
  ])(
    'tells a file that %s as what it is, while it is only looked at',
    async (_name, errcode, why, code) => {
      const root = await temporary();
      await foreign(root, 'create table t (x)');
      if (sqlite === undefined) {
        throw new Error('no SQLite');
      }
      const real = sqlite.DatabaseSync;
      // The real one for the probe in memory, and a failure for the file.
      const loadSqlite = () =>
        Promise.resolve({
          DatabaseSync: function (path: string) {
            if (path === ':memory:') {
              return new real(path);
            }
            throw Object.assign(new Error('failed'), { code: 'ERR_SQLITE_ERROR', errcode });
          },
        } as unknown as SqliteModule);

      const failed = await openChatDb({ root, loadSqlite, pause: () => Promise.resolve() }).catch(
        (error: unknown) => error,
      );

      expect(failed).toBeInstanceOf(StorageRefused);
      expect(failed).toMatchObject({ why, ...(code === undefined ? {} : { code }) });
    },
  );

  it('refuses a file that is no database, and does not change it', async () => {
    const root = await temporary();
    await mkdir(join(root, CHATS_FOLDER));
    await writeFile(fileOf(root), 'these are notes, and no database at all. '.repeat(40));
    const before = await digest(fileOf(root));

    expect(await refusal(open(root))).toBe('store-not-ours');

    expect(await digest(fileOf(root))).toBe(before);
  });

  it('refuses a folder where the database or a file beside it must be', async () => {
    for (const name of [CHATS_FILE, `${CHATS_FILE}-wal`, `${CHATS_FILE}-shm`]) {
      const root = await temporary();
      await mkdir(join(root, CHATS_FOLDER, name), { recursive: true });

      expect(await refusal(open(root)), name).toBe('store-not-a-file');
    }
  });

  it('refuses a link where the folder or the database must be', async (context) => {
    const elsewhere = await temporary();
    const root = await temporary();
    try {
      // A junction on Windows, where it needs no special right; a link elsewhere.
      await symlink(elsewhere, join(root, CHATS_FOLDER), 'junction');
    } catch (error) {
      if ((error as { code?: string }).code === 'EPERM') {
        context.skip();
      }
      throw error;
    }

    expect(await refusal(open(root))).toBe('store-not-a-folder');
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('refuses a given folder that is not there, or is a file, and makes nothing', async () => {
    const root = await temporary();
    await writeFile(join(root, 'file'), '');

    expect(await refusal(open(join(root, 'missing')))).toBe('root-not-a-folder');
    expect(await refusal(open(join(root, 'file')))).toBe('root-not-a-folder');
    expect(await readdir(root)).toEqual(['file']);
  });

  it('refuses a file where the folder of the store must be', async () => {
    const root = await temporary();
    await writeFile(join(root, CHATS_FOLDER), '');

    expect(await refusal(open(root))).toBe('store-not-a-folder');
  });

  it('says the store is busy when another engine holds it for longer than is waited, and opens it after', async () => {
    const root = await temporary();
    await mkdir(join(root, CHATS_FOLDER));
    if (sqlite === undefined) {
      throw new Error('no SQLite');
    }
    // Another engine holds the file in its one transaction of making it.
    const making = new sqlite.DatabaseSync(fileOf(root));
    making.exec('begin immediate; create table held (x)');

    expect(await refusal(open(root))).toBe('store-busy');

    // It gives up, and what it had begun is undone.
    making.exec('rollback');
    making.close();
    expect((await open(root)).databaseId).toMatch(/^[0-9a-f]{32}$/);
  });
});
