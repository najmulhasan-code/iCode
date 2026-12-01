import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeLine, readJournal } from './journal.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreDamaged, StoreRefusal, StoreRemoved } from './store.js';
import { closing, diskFiles, forceOpened, hasCode, writeWhole } from './storeFiles.js';
import { deletionRecord, readStoreHeader, storeHeaderBody } from './storeRules.js';
import { MemoryFiles, type Step } from './testing/memoryFiles.js';

const ROOT = '/store';
const WORKSPACE = 'a'.repeat(64);
const HOME = `${ROOT}/1/${WORKSPACE}`;
const id = (letter: string): string => letter.repeat(32);
const A = id('a');
const B = id('b');
const C = id('c');

const REQUEST = { adapter: 'scripted', builder: 1 };
const start = (turn: number, user = `question ${String(turn)}`) =>
  turnStartBody({ turn, user, request: REQUEST });
const reply = (turn: number) =>
  turnEndBody({
    turn,
    outcome: 'reply',
    stopReason: 'end',
    text: `answer ${String(turn)}`,
    parts: [{ kind: 'text', text: `answer ${String(turn)}` }],
  });

/** A store on a disk in memory, with ids given in order and a clock that stands still. */
function memory(ids: readonly string[] = [A, B, C], files = new MemoryFiles(ROOT)) {
  const left = [...ids];
  const store = new Store({
    files,
    root: ROOT,
    workspace: WORKSPACE,
    app: '0.1.0',
    now: () => 1_700_000_000_000,
    newId: () => left.shift() ?? 'f'.repeat(32),
  });
  return { files, store };
}

/** The bytes of a journal with one finished turn, as a file of the store. */
function journalBytes(name: string, format = 1): Uint8Array {
  let sum = '';
  const lines = [
    ['header', { ...storeHeaderBody({ file: name, lineage: [], start: 0 }), format }],
    ['turn-start', start(0)],
    ['turn-end', reply(0)],
  ] as const;
  return Buffer.concat(
    lines.map(([t, body], seq) => {
      const line = encodeLine({ seq, t, body }, sum);
      sum = line.sum;
      return line.bytes;
    }),
  );
}

/** Puts a journal folder there as another process left it. */
function put(files: MemoryFiles, name: string, parts: { journal?: Uint8Array; ready?: boolean }) {
  for (const folder of [`${ROOT}/1`, HOME, `${HOME}/journals`, `${HOME}/deleted`]) {
    if (!files.entries.has(folder)) {
      files.entries.set(folder, { kind: 'folder' });
    }
  }
  files.entries.set(`${HOME}/journals/${name}`, { kind: 'folder' });
  if (parts.journal !== undefined) {
    files.put(`${HOME}/journals/${name}/journal.jsonl`, parts.journal);
  }
  if (parts.ready !== false) {
    files.put(`${HOME}/journals/${name}/ready`, new Uint8Array());
  }
}

function putDeletion(
  files: MemoryFiles,
  name: string,
  record: Uint8Array | undefined,
  ready = true,
) {
  files.entries.set(`${HOME}/deleted/${name}`, { kind: 'folder' });
  if (record !== undefined) {
    files.put(`${HOME}/deleted/${name}/record.json`, record);
  }
  if (ready) {
    files.put(`${HOME}/deleted/${name}/ready`, new Uint8Array());
  }
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('a store', () => {
  it('takes the name of its workspace once: what it checked is what it uses', async () => {
    const files = new MemoryFiles(ROOT);
    let asked = 0;
    const options = {
      files,
      root: ROOT,
      newId: () => A,
      get workspace() {
        asked += 1;
        return asked > 1 ? '../../outside' : WORKSPACE;
      },
    };

    const store = new Store(options);
    await store.create();

    expect(asked).toBe(1);
    expect(files.log.filter((step) => step.includes('..'))).toEqual([]);
    expect(files.entries.has(`${HOME}/journals/${A}/ready`)).toBe(true);
  });

  it('is not made for a workspace that is no text, though it reads as a valid one', () => {
    const disguised = { toString: () => WORKSPACE } as unknown as string;

    expect(
      () => new Store({ files: new MemoryFiles(ROOT), root: ROOT, workspace: disguised }),
    ).toThrow(StoreRefusal);
  });

  it.each([
    '',
    'workspace',
    'A'.repeat(64),
    'a'.repeat(63),
    `${'a'.repeat(62)}/.`,
    '../'.repeat(21) + 'a',
    `${'a'.repeat(64)}/x`,
    `../${'a'.repeat(64)}`,
    'a'.repeat(65),
  ])('is not made for a workspace named %j', (workspace) => {
    expect(() => new Store({ files: new MemoryFiles(ROOT), root: ROOT, workspace })).toThrow(
      StoreRefusal,
    );
  });
});

describe('the generation', () => {
  it('is 1 when there is none, and asking makes nothing', async () => {
    const { files, store } = memory();

    expect(await store.generation()).toBe(1);
    expect(files.paths()).toEqual([`${ROOT}/`]);
  });

  it('is the highest folder whose name is a whole number, by its value', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/1`, `${ROOT}/2`, `${ROOT}/10`, `${ROOT}/9`);

    expect(await memory([], files).store.generation()).toBe(10);
    expect(files.paths()).toHaveLength(5);
  });

  // Each of these would be a higher generation than 3 if it were read as a number.
  it.each([
    '07',
    '+7',
    '7.5',
    '1e3',
    '7x',
    ' 7',
    '7 ',
    '0x7',
    '99999999999999999',
    '9007199254740993',
  ])('is not a folder named %j', async (name) => {
    const files = new MemoryFiles(ROOT, `${ROOT}/3`);
    files.entries.set(`${ROOT}/${name}`, { kind: 'folder' });

    expect(await memory([], files).store.generation()).toBe(3);
  });

  it('is not a folder named 0 or by nothing', async () => {
    const files = new MemoryFiles(ROOT);
    files.entries.set(`${ROOT}/0`, { kind: 'folder' });
    files.entries.set(`${ROOT}/-1`, { kind: 'folder' });

    // Neither counts, so there is no generation yet.
    const { store } = memory([A], files);
    expect(await store.generation()).toBe(1);
    expect((await store.create()).ref.generation).toBe(1);
    expect(files.entries.has(`${ROOT}/1/${WORKSPACE}/journals/${A}/ready`)).toBe(true);
    expect(files.paths().filter((path) => path.startsWith(`${ROOT}/0/`))).toEqual([`${ROOT}/0/`]);
  });

  it('is the highest number that can be counted with, and no higher', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/9007199254740991`, `${ROOT}/12`);

    expect(await memory([], files).store.generation()).toBe(9007199254740991);
  });

  it('is not a file or a link with the name of a number', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/2`);
    files.put(`${ROOT}/5`, new Uint8Array());
    files.entries.set(`${ROOT}/7`, { kind: 'link' });

    expect(await memory([], files).store.generation()).toBe(2);
  });

  it('is the same for two processes that start the first chats at the same moment', async () => {
    const files = new MemoryFiles(ROOT);
    const first = memory([A], files).store;
    const second = memory([B], files).store;
    let played = false;
    // The second process starts its chat between the first one's look at
    // the root and its making of the first generation.
    files.before = async (step) => {
      if (step === `makeFolder ${ROOT}/1` && !played) {
        played = true;
        expect((await second.create()).ref).toMatchObject({ generation: 1, id: B });
      }
    };

    expect((await first.create()).ref).toMatchObject({ generation: 1, id: A });
    expect(played).toBe(true);
    expect((await first.read()).journals.map((journal) => journal.id)).toEqual([A, B]);
  });

  it.each<[string, (files: MemoryFiles) => void]>([
    [
      'a file',
      (files) => {
        files.put(`${ROOT}/1`, new Uint8Array());
      },
    ],
    ['a link', (files) => files.entries.set(`${ROOT}/1`, { kind: 'link' })],
  ])(
    'is not made where %s has the name of the first one, and nothing is written there',
    async (_name, arrange) => {
      const { files, store } = memory();
      arrange(files);
      const before = files.paths();

      await expect(store.create()).rejects.toBeInstanceOf(StoreDamaged);
      expect(files.paths()).toEqual(before);
      // To a reader there is no generation: nothing was saved.
      expect(await store.read()).toStrictEqual({ generation: 1, journals: [], deletions: [] });
    },
  );

  it('fails when the root is not there, and makes nothing', async () => {
    const files = new MemoryFiles();

    await expect(memory([], files).store.generation()).rejects.toThrow('ENOENT');
    expect(files.paths()).toEqual([]);
  });
});

describe('starting a chat', () => {
  it('makes a folder of its own, the journal with its header, and the marker', async () => {
    const { files, store } = memory();

    const { ref, journal } = await store.create();

    expect(ref).toStrictEqual({ generation: 1, workspace: WORKSPACE, id: A });
    expect(files.paths()).toEqual([
      `${ROOT}/`,
      `${ROOT}/1/`,
      `${HOME}/`,
      `${HOME}/deleted/`,
      `${HOME}/journals/`,
      `${HOME}/journals/${A}/`,
      `${HOME}/journals/${A}/journal.jsonl`,
      `${HOME}/journals/${A}/ready`,
    ]);
    const header = readJournal(
      files.bytes(`${HOME}/journals/${A}/journal.jsonl`) ?? new Uint8Array(),
    );
    expect(header.end).toBe('clean');
    expect(readStoreHeader(header.records[0]?.body ?? {})).toStrictEqual({
      file: A,
      lineage: [],
      start: 0,
      app: '0.1.0',
      at: 1_700_000_000_000,
    });
    expect(files.bytes(`${HOME}/journals/${A}/ready`)).toHaveLength(0);
    // The journal is open and takes the first turn.
    await expect(journal.append('turn-start', start(0))).resolves.toMatchObject({ seq: 1 });
  });

  it('makes the marker only after the journal and every folder above it were forced to disk', async () => {
    const { files, store } = memory();

    // The first chat of a store: every folder on the way is new.
    await store.create();

    const folder = `${HOME}/journals/${A}`;
    const steps = files.log.slice(files.log.indexOf(`makeFolder ${folder}`));
    expect(steps).toEqual([
      `makeFolder ${folder}`,
      `openNew ${folder}/journal.jsonl`,
      `write ${folder}/journal.jsonl`,
      `sync ${folder}/journal.jsonl`,
      // Each folder in which one was newly made, from the root down.
      `forceFolder ${ROOT}`,
      `forceFolder ${ROOT}/1`,
      `forceFolder ${HOME}`,
      `forceFolder ${HOME}/journals`,
      `forceFolder ${folder}`,
      `writeNew ${folder}/ready`,
      `forceFolder ${folder}`,
      // A last look: whether all saved chats were removed meanwhile.
      `list ${ROOT}`,
      `kind ${ROOT}/1`,
    ]);
  });

  it('forces only the folders in which something was newly made', async () => {
    const { files, store } = memory([A, B, C]);
    await store.create();
    const forced = (from: number) =>
      files.log.slice(from).filter((step) => step.startsWith('forceFolder'));

    // A second chat in the same workspace: only its own folder is new.
    let from = files.log.length;
    await store.create();
    expect(forced(from)).toEqual([
      `forceFolder ${HOME}/journals`,
      `forceFolder ${HOME}/journals/${B}`,
      `forceFolder ${HOME}/journals/${B}`,
    ]);

    // The first chat of another workspace in a generation that is there.
    const other = 'b'.repeat(64);
    const second = new Store({ files, root: ROOT, workspace: other, newId: () => C });
    from = files.log.length;
    await second.create();
    expect(forced(from)).toEqual([
      `forceFolder ${ROOT}/1`,
      `forceFolder ${ROOT}/1/${other}`,
      `forceFolder ${ROOT}/1/${other}/journals`,
      `forceFolder ${ROOT}/1/${other}/journals/${C}`,
      `forceFolder ${ROOT}/1/${other}/journals/${C}`,
    ]);
  });

  it.each([ROOT, `${ROOT}/1`, HOME, `${HOME}/journals`, `${HOME}/journals/${A}`])(
    'makes no marker when forcing %s fails',
    async (folder) => {
      const { files, store } = memory();
      files.before = (step) => {
        if (step === `forceFolder ${folder}`) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
      };

      await expect(store.create()).rejects.toThrow('EIO');

      expect(files.entries.has(`${HOME}/journals/${A}/ready`)).toBe(false);
      expect(await store.list()).toEqual([]);
    },
  );

  it.each(['journals', 'deleted'])(
    'forces the workspace when only the folder %s was missing in it',
    async (missing) => {
      const { files, store } = memory();
      const other = missing === 'journals' ? 'deleted' : 'journals';
      for (const folder of [`${ROOT}/1`, HOME, `${HOME}/${other}`]) {
        files.entries.set(folder, { kind: 'folder' });
      }

      await store.create();

      expect(files.log.filter((step) => step.startsWith('forceFolder')).slice(0, 2)).toEqual([
        `forceFolder ${HOME}`,
        `forceFolder ${HOME}/journals`,
      ]);
    },
  );

  it('makes the header before the file, so that a header that cannot be made leaves no file', async () => {
    const files = new MemoryFiles(ROOT);
    const store = new Store({
      files,
      root: ROOT,
      workspace: WORKSPACE,
      now: () => Number.NaN,
      newId: () => A,
    });

    await expect(store.create()).rejects.toThrow('a time is not a count');
    expect(files.paths().filter((path) => path.includes(`/journals/${A}`))).toEqual([
      `${HOME}/journals/${A}/`,
    ]);
  });

  it('makes every folder by itself and none with its parents', async () => {
    const { files, store } = memory();

    await store.create();

    expect(files.log.filter((step) => step.startsWith('makeFolder'))).toEqual([
      `makeFolder ${ROOT}/1`,
      `makeFolder ${HOME}`,
      `makeFolder ${HOME}/journals`,
      `makeFolder ${HOME}/deleted`,
      `makeFolder ${HOME}/journals/${A}`,
    ]);
  });

  it('is not seen by another process before its marker is there', async () => {
    const { files, store } = memory();
    const other = memory([], files).store;
    const seen: [Step, number][] = [];
    let looking = false;
    files.before = async (step) => {
      // The other process reads the list before every step of this one.
      if (!looking && (step.includes(`journals/${A}`) || step.startsWith('forceFolder'))) {
        looking = true;
        seen.push([step, (await other.read()).journals.length]);
        looking = false;
      }
    };

    await store.create();

    const marker = seen.findIndex(([step]) => step === `writeNew ${HOME}/journals/${A}/ready`);
    expect(marker).toBeGreaterThan(3);
    expect(seen.slice(0, marker + 1).map(([, count]) => count)).toEqual(
      seen.slice(0, marker + 1).map(() => 0),
    );
    expect(seen.slice(marker + 1).map(([, count]) => count)).toEqual([1]);
  });

  it('takes another id when a folder with the first one exists, and leaves that folder as it is', async () => {
    const { files, store } = memory([A, A, B]);
    put(files, A, { journal: journalBytes(A) });
    const before = files.bytes(`${HOME}/journals/${A}/journal.jsonl`);

    const { ref } = await store.create();

    expect(ref.id).toBe(B);
    expect(files.bytes(`${HOME}/journals/${A}/journal.jsonl`)).toBe(before);
    expect(files.log.filter((step) => step.startsWith('openNew'))).toEqual([
      `openNew ${HOME}/journals/${B}/journal.jsonl`,
    ]);
  });

  it('takes another id also when the folder with the first one holds nothing, as a removed chat leaves it', async () => {
    const { files, store } = memory([A, B]);
    put(files, A, { ready: false });

    expect((await store.create()).ref.id).toBe(B);
    expect(files.paths()).not.toContain(`${HOME}/journals/${A}/journal.jsonl`);
  });

  it('gives up when no id can be found that is not in use', async () => {
    const { files, store } = memory(Array.from({ length: 20 }, () => A));
    put(files, A, { ready: false });

    await expect(store.create()).rejects.toThrow('no new id could be found');
    expect(files.log.filter((step) => step === `makeFolder ${HOME}/journals/${A}`)).toHaveLength(8);
  });

  it.each(['A'.repeat(32), 'a'.repeat(31), '../x', ''])(
    'refuses a new id of the form %j before it touches the disk with it',
    async (bad) => {
      const { files, store } = memory([bad]);

      await expect(store.create()).rejects.toBeInstanceOf(StoreRefusal);
      expect(files.paths().filter((path) => path.includes('/journals/'))).toEqual([
        `${HOME}/journals/`,
      ]);
    },
  );

  it('fails as removed when the generation is gone before its folders are made', async () => {
    const { files, store } = memory();
    files.before = (step) => {
      if (step === `makeFolder ${HOME}`) {
        files.removeTree(`${ROOT}/1`);
      }
    };

    await expect(store.create()).rejects.toBeInstanceOf(StoreRemoved);
    expect(files.paths()).toEqual([`${ROOT}/`]);
  });

  it('fails as removed when the generation is gone before the folder of the chat is made', async () => {
    const { files, store } = memory();
    files.before = (step) => {
      if (step === `makeFolder ${HOME}/journals/${A}`) {
        files.removeTree(`${ROOT}/1`);
      }
    };

    await expect(store.create()).rejects.toBeInstanceOf(StoreRemoved);
    expect(files.paths()).toEqual([`${ROOT}/`]);
  });

  it.each<[string, string]>([
    ['the workspace', HOME],
    ['its journals', `${HOME}/journals`],
    ['its deletions', `${HOME}/deleted`],
  ])('does not go through a file or a link where the folder of %s must be', async (_name, path) => {
    for (const entry of [
      { kind: 'link' } as const,
      { kind: 'file', bytes: new Uint8Array(), forced: new Uint8Array() } as const,
    ]) {
      const { files, store } = memory();
      files.entries.set(`${ROOT}/1`, { kind: 'folder' });
      if (path !== HOME) {
        files.entries.set(HOME, { kind: 'folder' });
      }
      files.entries.set(path, entry);
      await expect(store.create()).rejects.toBeInstanceOf(StoreDamaged);
      // No chat was started, and nothing was made in what is no folder.
      expect(files.paths().filter((made) => made.includes(`/journals/${A}`))).toEqual([]);
      expect(files.paths().filter((made) => made.startsWith(`${path}/`))).toEqual([]);
    }
  });

  it.each<[string, (files: MemoryFiles) => string]>([
    ['its journal is made', () => `openNew ${HOME}/journals/${A}/journal.jsonl`],
    ['its marker is made', () => `writeNew ${HOME}/journals/${A}/ready`],
  ])('fails as removed when the generation is gone just before %s', async (_name, at) => {
    const { files, store } = memory();
    const step = at(files);
    files.before = (now) => {
      if (now === step) {
        files.removeTree(`${ROOT}/1`);
      }
    };

    await expect(store.create()).rejects.toBeInstanceOf(StoreRemoved);
  });

  it('fails as removed when a higher generation is there before the start ends', async () => {
    const { files, store } = memory();
    // All saved chats are removed while the chat is being started.
    files.before = (step) => {
      if (step === `forceFolder ${HOME}/journals`) {
        files.entries.set(`${ROOT}/2`, { kind: 'folder' });
      }
    };

    await expect(store.create()).rejects.toBeInstanceOf(StoreRemoved);
    expect(files.log).toContain(`close ${HOME}/journals/${A}/journal.jsonl`);
    expect(await store.list()).toEqual([]);
  });

  it('leaves no chat in the list when any one step fails, and the next chat gets another id', async () => {
    const clean = memory();
    await clean.store.create();
    const from = clean.files.log.indexOf(`makeFolder ${HOME}/journals/${A}`);
    const steps = clean.files.log.slice(from);
    expect(steps.length).toBe(13);
    const marker = steps.indexOf(`writeNew ${HOME}/journals/${A}/ready`);

    // Each step by its place, since some steps are done twice.
    for (const [place, failing] of steps.entries()) {
      const { files, store } = memory();
      files.before = () => {
        if (files.log.length - 1 === from + place) {
          throw new Error(`failed at step ${String(place)}: ${failing}`);
        }
      };
      const label = `${String(place)} ${failing}`;

      if (failing.startsWith('write ')) {
        // A write of the header that fails is settled by the journal: the
        // line is written again, and the chat is started.
        await expect(store.create(), label).resolves.toMatchObject({ ref: { id: A } });
        expect((await store.read()).journals, label).toMatchObject([{ id: A, state: 'sound' }]);
        continue;
      }
      await expect(store.create(), label).rejects.toThrow();

      // The marker is the last thing made. A failure after it leaves a chat
      // that counts though its maker was told that the start failed: it
      // holds no turn and nobody writes to it, so it is in no list.
      expect(files.entries.has(`${HOME}/journals/${A}/ready`), label).toBe(place > marker);
      expect((await store.read()).journals.length, label).toBe(place > marker ? 1 : 0);
      expect(await store.list(), label).toEqual([]);
      // The journal file was closed, when it had been opened.
      if (place > 1) {
        expect(files.log, label).toContain(`close ${HOME}/journals/${A}/journal.jsonl`);
      }
      expect((await store.create()).ref.id, label).toBe(B);
    }
  });
});

describe('reading a workspace', () => {
  it('finds nothing, and makes nothing, where nothing was saved', async () => {
    const { files, store } = memory();

    expect(await store.read()).toStrictEqual({ generation: 1, journals: [], deletions: [] });
    expect(await store.list()).toEqual([]);
    expect(files.paths()).toEqual([`${ROOT}/`]);
  });

  it('lists a chat whose journal cannot be read just now as one that cannot be used, and the others still', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    put(files, B, { journal: journalBytes(B) });
    put(files, C, { journal: journalBytes(C) });
    // Another program holds one journal open and lets nobody else read it.
    files.before = (step) => {
      if (step === `read ${HOME}/journals/${B}/journal.jsonl`) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
    };

    expect((await store.list()).map((row) => [row.id, row.kind])).toEqual([
      [A, 'chat'],
      [B, 'unusable'],
      [C, 'chat'],
    ]);
    expect((await store.read()).journals[1]).toStrictEqual({
      id: B,
      state: 'damaged',
      reason: 'the journal could not be read',
    });
  });

  it('fails the reading when the record of a deletion cannot be read, so that no deleted chat comes back', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    putDeletion(files, C, utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] }))));
    files.before = (step) => {
      if (step === `read ${HOME}/deleted/${C}/record.json`) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
    };

    await expect(store.list()).rejects.toThrow('EBUSY');
  });

  it.each(['journals', 'deleted'])(
    'fails as damaged when a file or a link stands where the folder of the %s must be',
    async (name) => {
      for (const entry of [
        { kind: 'link' } as const,
        { kind: 'file', bytes: new Uint8Array(), forced: new Uint8Array() } as const,
      ]) {
        const { files, store } = memory();
        put(files, A, { journal: journalBytes(A) });
        files.removeTree(`${HOME}/${name}`);
        files.entries.set(`${HOME}/${name}`, entry);

        await expect(store.read()).rejects.toBeInstanceOf(StoreDamaged);
      }
    },
  );

  it('lists a chat with the name it is known by', async () => {
    const { store } = memory();
    const { ref, journal } = await store.create();
    await journal.append('turn-start', start(0, 'The first message'));
    await journal.append('turn-end', reply(0));

    expect(await store.list()).toStrictEqual([
      { id: A, kind: 'chat', first: 'The first message', turns: 1, continuation: false, ref },
    ]);
  });

  it('lists no chat that holds no turn yet', async () => {
    const { store } = memory();
    await store.create();

    expect((await store.read()).journals).toHaveLength(1);
    expect(await store.list()).toEqual([]);
  });

  it('reads the journals in the order of their ids, each before any deletion', async () => {
    const { files, store } = memory();
    put(files, C, { journal: journalBytes(C) });
    put(files, A, { journal: journalBytes(A) });
    put(files, 'd'.repeat(32), { journal: journalBytes('d'.repeat(32)) });
    put(files, B, { journal: journalBytes(B) });
    putDeletion(
      files,
      'e'.repeat(32),
      utf8(JSON.stringify(deletionRecord({ file: B, lineage: [] }))),
    );
    files.log.length = 0;

    const reading = await store.read();

    const D = 'd'.repeat(32);
    expect(reading.journals.map((journal) => journal.id)).toEqual([A, B, C, D]);
    const reads = files.log.filter((step) => step.startsWith('read '));
    expect(reads).toEqual([
      `read ${HOME}/journals/${A}/journal.jsonl`,
      `read ${HOME}/journals/${B}/journal.jsonl`,
      `read ${HOME}/journals/${C}/journal.jsonl`,
      `read ${HOME}/journals/${D}/journal.jsonl`,
      `read ${HOME}/deleted/${'e'.repeat(32)}/record.json`,
    ]);
  });

  it.each<[string, (files: MemoryFiles) => void]>([
    [
      'a folder without a marker',
      (files) => {
        put(files, B, { journal: journalBytes(B), ready: false });
      },
    ],
    [
      'a folder whose marker is a folder',
      (files) => {
        put(files, B, { journal: journalBytes(B), ready: false });
        files.entries.set(`${HOME}/journals/${B}/ready`, { kind: 'folder' });
      },
    ],
    [
      'a folder whose marker is a link',
      (files) => {
        put(files, B, { journal: journalBytes(B), ready: false });
        files.entries.set(`${HOME}/journals/${B}/ready`, { kind: 'link' });
      },
    ],
    [
      'a link with the name of an id',
      (files) => {
        put(files, A, { journal: journalBytes(A) });
        files.entries.set(`${HOME}/journals/${B}`, { kind: 'link' });
        files.entries.set(`${HOME}/journals/${B}/ready`, {
          kind: 'file',
          bytes: new Uint8Array(),
          forced: new Uint8Array(),
        });
      },
    ],
    [
      'a file with the name of an id',
      (files) => {
        put(files, A, { journal: journalBytes(A) });
        files.put(`${HOME}/journals/${B}`, new Uint8Array());
      },
    ],
    [
      'a folder whose name is no id',
      (files) => {
        put(files, A, { journal: journalBytes(A) });
        files.entries.set(`${HOME}/journals/notes`, { kind: 'folder' });
        files.put(`${HOME}/journals/notes/ready`, new Uint8Array());
        files.put(`${HOME}/journals/notes/journal.jsonl`, journalBytes(B));
      },
    ],
  ])('does not count %s', async (_name, arrange) => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    arrange(files);

    expect((await store.read()).journals.map((journal) => journal.id)).toEqual([A]);
    expect((await store.list()).map((row) => row.id)).toEqual([A]);
  });

  it.each<[string, (files: MemoryFiles) => void, string]>([
    [
      'whose journal is not there',
      (files) => {
        put(files, B, {});
      },
      'damaged',
    ],
    [
      'whose journal is a link',
      (files) => {
        put(files, B, {});
        // The link leads to a good journal, which must not be read through it.
        files.entries.set(`${HOME}/journals/${B}/journal.jsonl`, {
          kind: 'link',
          bytes: journalBytes(B),
        });
      },
      'damaged',
    ],
    [
      'whose journal is damaged',
      (files) => {
        put(files, B, { journal: utf8('not a journal\n') });
      },
      'damaged',
    ],
    [
      'whose journal names another file',
      (files) => {
        put(files, B, { journal: journalBytes(C) });
      },
      'damaged',
    ],
    [
      'of a newer format',
      (files) => {
        put(files, B, { journal: journalBytes(B, 2) });
      },
      'newer',
    ],
  ])(
    'lists a folder with a marker %s as a file that cannot be used',
    async (_name, arrange, why) => {
      const { files, store } = memory();
      arrange(files);

      expect(await store.list()).toStrictEqual([
        { id: B, kind: 'unusable', why, ref: { generation: 1, workspace: WORKSPACE, id: B } },
      ]);
    },
  );

  it('takes a chat out of the list when a deletion that is ready names it', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    put(files, B, { journal: journalBytes(B) });
    putDeletion(files, C, utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] }))));

    expect((await store.list()).map((row) => row.id)).toEqual([B]);
  });

  it.each<[string, (files: MemoryFiles) => void]>([
    [
      'without its marker',
      (files) => {
        putDeletion(
          files,
          C,
          utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] }))),
          false,
        );
      },
    ],
    [
      'whose record is half written',
      (files) => {
        putDeletion(
          files,
          C,
          utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] })).slice(0, 30)),
        );
      },
    ],
    [
      'whose record is not valid',
      (files) => {
        putDeletion(files, C, utf8(JSON.stringify({ format: 1, file: A })));
      },
    ],
    [
      'whose record is not text',
      (files) => {
        putDeletion(files, C, Uint8Array.from([0xff, 0xfe, 0x00]));
      },
    ],
    [
      'in a folder whose name is no id',
      (files) => {
        files.entries.set(`${HOME}/deleted/x`, { kind: 'folder' });
        files.put(
          `${HOME}/deleted/x/record.json`,
          utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] }))),
        );
        files.put(`${HOME}/deleted/x/ready`, new Uint8Array());
      },
    ],
  ])('a deletion %s counts for nothing', async (_name, arrange) => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    arrange(files);

    expect((await store.read()).deletions).toEqual([]);
    expect((await store.list()).map((row) => row.id)).toEqual([A]);
  });

  it.each<[string, (files: MemoryFiles) => void]>([
    ['is not there', () => undefined],
    [
      'is a link',
      (files) => {
        files.entries.set(`${HOME}/deleted/${C}/record.json`, {
          kind: 'link',
          bytes: utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] }))),
        });
      },
    ],
    [
      'is a folder',
      (files) => files.entries.set(`${HOME}/deleted/${C}/record.json`, { kind: 'folder' }),
    ],
  ])(
    'fails the reading when the record of a deletion with its marker %s',
    async (_name, arrange) => {
      const { files, store } = memory();
      put(files, A, { journal: journalBytes(A) });
      putDeletion(files, C, undefined);
      arrange(files);

      // A marker says a deletion is there. To pass it over would bring a
      // deleted chat back into the list.
      await expect(store.read()).rejects.toBeInstanceOf(StoreDamaged);
      await expect(store.list()).rejects.toBeInstanceOf(StoreDamaged);
    },
  );

  it.each<[string, string]>([
    ['the generation', `${ROOT}/1`],
    ['the workspace', HOME],
  ])(
    'fails as damaged when a link or a file stands where the folder of %s must be',
    async (_name, path) => {
      for (const entry of [
        { kind: 'link' } as const,
        { kind: 'file', bytes: new Uint8Array(), forced: new Uint8Array() } as const,
      ]) {
        const { files, store } = memory();
        put(files, A, { journal: journalBytes(A) });
        // Another generation is there too, so that this one is not the question.
        files.entries.set(path, entry);
        if (path === `${ROOT}/1`) {
          // A generation that is no folder is no generation: nothing was saved.
          expect(await store.read()).toStrictEqual({ generation: 1, journals: [], deletions: [] });
          expect(await store.session({ generation: 1, workspace: WORKSPACE, id: A })).toStrictEqual(
            {
              why: 'not-found',
            },
          );
        } else {
          await expect(store.read()).rejects.toBeInstanceOf(StoreDamaged);
          await expect(
            store.session({ generation: 1, workspace: WORKSPACE, id: A }),
          ).rejects.toBeInstanceOf(StoreDamaged);
        }
      }
    },
  );

  it('asks nothing of the disk below the root where there is no generation', async () => {
    const { files, store } = memory();
    files.entries.set(`${ROOT}/1`, { kind: 'link' });
    files.log.length = 0;

    await store.read();
    await store.session({ generation: 1, workspace: WORKSPACE, id: A });

    expect(files.log.filter((step) => step.includes(`${ROOT}/1/`))).toEqual([]);
  });

  it('fails the reading when a chat folder cannot be asked what it is', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    files.before = (step) => {
      if (step === `kind ${HOME}/journals/${A}`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    // Nothing says then whether a chat is there.
    await expect(store.list()).rejects.toThrow('EBUSY');
  });

  it('lists a chat as one that cannot be used when its journal cannot be asked what it is', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    files.before = (step) => {
      if (step === `kind ${HOME}/journals/${A}/journal.jsonl`) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
    };

    expect((await store.list()).map((row) => row.kind)).toEqual(['unusable']);
  });

  it('reads the present generation only', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    files.entries.set(`${ROOT}/2`, { kind: 'folder' });

    expect(await store.read()).toStrictEqual({ generation: 2, journals: [], deletions: [] });
    expect(await store.list()).toEqual([]);
  });

  it('names a chat by the generation it was found in', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/1`, `${ROOT}/4`);
    const { store } = memory([A], files);
    const { ref, journal } = await store.create();
    await journal.append('turn-start', start(0));

    expect(ref.generation).toBe(4);
    expect((await store.list()).map((row) => row.ref)).toStrictEqual([ref]);
    expect(files.entries.has(`${ROOT}/4/${WORKSPACE}/journals/${A}/ready`)).toBe(true);
    expect(files.entries.has(`${ROOT}/1/${WORKSPACE}`)).toBe(false);
  });

  it('reads another workspace as its own', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    const other = new Store({ files, root: ROOT, workspace: 'b'.repeat(64) });

    expect(await other.list()).toEqual([]);
    expect(await store.list()).toHaveLength(1);
  });
});

describe('reading one chat', () => {
  const ref = (name: string, generation = 1): ChatRef => ({
    generation,
    workspace: WORKSPACE,
    id: name,
  });

  it('gives its session', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });

    const session = await store.session(ref(A));

    expect(session).toMatchObject({ file: A });
    expect('display' in session && session.display.map((entry) => entry.kind)).toEqual([
      'user',
      'reply',
    ]);
  });

  it.each<[string, (files: MemoryFiles) => void, string]>([
    ['is not there', () => undefined, 'not-found'],
    [
      'has no marker',
      (files) => {
        put(files, A, { journal: journalBytes(A), ready: false });
      },
      'not-found',
    ],
    [
      'has a marker and no journal',
      (files) => {
        put(files, A, {});
      },
      'damaged',
    ],
    [
      'is damaged',
      (files) => {
        put(files, A, { journal: utf8('not a journal\n') });
      },
      'damaged',
    ],
    [
      'names another file',
      (files) => {
        put(files, A, { journal: journalBytes(B) });
      },
      'damaged',
    ],
    [
      'is of a newer format',
      (files) => {
        put(files, A, { journal: journalBytes(A, 2) });
      },
      'newer',
    ],
  ])('gives a reason when it %s', async (_name, arrange, why) => {
    const { files, store } = memory();
    put(files, B, { journal: journalBytes(B) });
    arrange(files);

    expect(await store.session(ref(A))).toStrictEqual({ why });
  });

  it('does not look up a name of a lower generation in the present one', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    files.entries.set(`${ROOT}/2`, { kind: 'folder' });
    for (const folder of [
      `${ROOT}/2/${WORKSPACE}`,
      `${ROOT}/2/${WORKSPACE}/journals`,
      `${ROOT}/2/${WORKSPACE}/journals/${A}`,
    ]) {
      files.entries.set(folder, { kind: 'folder' });
    }
    files.put(`${ROOT}/2/${WORKSPACE}/journals/${A}/journal.jsonl`, journalBytes(A));
    files.put(`${ROOT}/2/${WORKSPACE}/journals/${A}/ready`, new Uint8Array());

    // The same id is there in the present generation: another chat.
    expect(await store.session(ref(A, 1))).toStrictEqual({ why: 'removed' });
    expect(await store.session(ref(A, 2))).toMatchObject({ file: A });
  });

  it('does not go through a link that has the name of a chat', async () => {
    const { files, store } = memory();
    put(files, B, { journal: journalBytes(B) });
    // Behind the link is a folder with a marker and a journal that names A.
    files.entries.set(`${HOME}/journals/${A}`, { kind: 'link' });
    for (const [name, bytes] of [
      ['journal.jsonl', journalBytes(A)],
      ['ready', new Uint8Array()],
    ] as const) {
      files.entries.set(`${HOME}/journals/${A}/${name}`, { kind: 'file', bytes, forced: bytes });
    }

    expect(await store.session(ref(A))).toStrictEqual({ why: 'not-found' });
    expect((await store.list()).map((row) => row.id)).toEqual([B]);
  });

  it('takes a name once: what it checked is what it uses', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    let asked = 0;
    // A name that answers well once and badly ever after.
    const shifting = {
      workspace: WORKSPACE,
      get generation() {
        asked += 1;
        return asked > 3 ? Number.NaN : 1;
      },
      get id() {
        asked += 1;
        return asked > 3 ? '../../../outside' : A;
      },
    };
    files.log.length = 0;

    expect(await store.session(shifting)).toMatchObject({ file: A });
    expect(asked).toBe(2);
    expect(files.log.filter((step) => step.includes('..'))).toEqual([]);
  });

  it('gives a reason when its journal cannot be read just now', async () => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    files.before = (step) => {
      if (step.startsWith('read ')) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    expect(await store.session(ref(A))).toStrictEqual({ why: 'damaged' });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 1.5, 0, -1, 2 ** 53, '1' as unknown as number])(
    'refuses a name with the generation %s',
    async (generation) => {
      const { files, store } = memory();
      put(files, A, { journal: journalBytes(A) });
      files.log.length = 0;

      await expect(store.session(ref(A, generation))).rejects.toBeInstanceOf(StoreRefusal);
      expect(files.log).toEqual([]);
    },
  );

  it.each<[string, ChatRef]>([
    ['of another workspace', { generation: 1, workspace: 'b'.repeat(64), id: A }],
    [
      'with an id that would leave its folder',
      { generation: 1, workspace: WORKSPACE, id: '../../x' },
    ],
    ['with an id in capitals', { generation: 1, workspace: WORKSPACE, id: 'A'.repeat(32) }],
  ])('refuses a name %s, and touches nothing', async (_name, bad) => {
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    files.log.length = 0;

    await expect(store.session(bad)).rejects.toBeInstanceOf(StoreRefusal);
    expect(files.log).toEqual([]);
  });
});

describe('writing a new file whole', () => {
  /** A file that takes the given numbers of bytes, one write after another. */
  function taking(counts: readonly number[]) {
    const left = [...counts];
    const written: [number, number][] = [];
    return {
      written,
      write: (_bytes: Uint8Array, offset: number, length: number, position: number) => {
        expect(position).toBe(offset);
        const bytesWritten = left.shift() ?? length;
        written.push([offset, length]);
        return Promise.resolve({ bytesWritten });
      },
    };
  }

  it('goes on until every byte was taken, each write from where the last one ended', async () => {
    const file = taking([3, 1, 4]);

    await writeWhole(file, new Uint8Array(10));

    expect(file.written).toEqual([
      [0, 10],
      [3, 7],
      [4, 6],
      [8, 2],
    ]);
  });

  it('writes nothing of a file without bytes', async () => {
    const file = taking([]);

    await writeWhole(file, new Uint8Array());

    expect(file.written).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN, 11])(
    'fails when a write says it took %s bytes of ten',
    async (count) => {
      const file = taking([count]);

      await expect(writeWhole(file, new Uint8Array(10))).rejects.toThrow('the file took no bytes');
      // It was not asked again and again.
      expect(file.written).toHaveLength(1);
    },
  );

  it('tells the failure of a write that comes after a part was taken', async () => {
    let asked = 0;
    const file = {
      write: () => {
        asked += 1;
        return asked === 1
          ? Promise.resolve({ bytesWritten: 4 })
          : Promise.reject(new Error('EIO'));
      },
    };

    await expect(writeWhole(file, new Uint8Array(10))).rejects.toThrow('EIO');
    expect(asked).toBe(2);
  });

  it('fails when a later write takes nothing', async () => {
    const file = taking([4, 0]);

    await expect(writeWhole(file, new Uint8Array(10))).rejects.toThrow('the file took no bytes');
    expect(file.written).toHaveLength(2);
  });
});

describe('forcing a folder that was opened', () => {
  const failing = (code: string) => ({
    sync: () => Promise.reject(Object.assign(new Error(code), { code })),
  });

  it('passes over the one refusal of Windows, and only there', async () => {
    await expect(forceOpened(failing('EPERM'), 'win32')).resolves.toBeUndefined();
    await expect(forceOpened(failing('EPERM'), 'linux')).rejects.toThrow('EPERM');
    await expect(forceOpened(failing('EPERM'), 'darwin')).rejects.toThrow('EPERM');
  });

  it.each(['EIO', 'EACCES', 'EISDIR', 'EINVAL', 'ENOENT'])(
    'fails with %s on every system',
    async (code) => {
      for (const platform of ['win32', 'linux', 'darwin']) {
        await expect(forceOpened(failing(code), platform)).rejects.toThrow(code);
      }
    },
  );

  it('forces where the system can', async () => {
    let forced = 0;
    await forceOpened({ sync: () => Promise.resolve(void (forced += 1)) }, 'linux');

    expect(forced).toBe(1);
  });
});

describe('closing a file after work on it', () => {
  it('closes after the work, and tells a failure of closing when the work was done', async () => {
    const order: string[] = [];
    const file = {
      close: () => {
        order.push('close');
        return Promise.reject(new Error('close failed'));
      },
    };

    await expect(closing(file, () => Promise.resolve(void order.push('work')))).rejects.toThrow(
      'close failed',
    );
    expect(order).toEqual(['work', 'close']);
  });

  it('tells the failure of the work, and not one of closing over it, and still closes', async () => {
    let closed = 0;
    const file = {
      close: () => {
        closed += 1;
        return Promise.reject(new Error('close failed'));
      },
    };

    await expect(closing(file, () => Promise.reject(new Error('work failed')))).rejects.toThrow(
      'work failed',
    );
    expect(closed).toBe(1);
  });

  it('closes once when all goes well', async () => {
    let closed = 0;
    await closing({ close: () => Promise.resolve(void (closed += 1)) }, () => Promise.resolve());

    expect(closed).toBe(1);
  });
});

describe('the store on a real disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });
  async function root(): Promise<string> {
    const made = (await mkdtemp(join(tmpdir(), 'icode-store-'))).replaceAll('\\', '/');
    folders.push(made);
    return made;
  }

  it('starts a chat, and another store finds and reads it', async () => {
    const at = await root();
    const store = new Store({ files: diskFiles, root: at, workspace: WORKSPACE, app: '0.1.0' });
    const { ref, journal } = await store.create();
    await journal.append('turn-start', start(0, 'saved on a disk'));
    await journal.append('turn-end', reply(0));
    await journal.close();
    expect(ref.id).toMatch(/^[0-9a-f]{32}$/);

    const again = new Store({ files: diskFiles, root: at, workspace: WORKSPACE });

    expect(await again.list()).toStrictEqual([
      { id: ref.id, kind: 'chat', first: 'saved on a disk', turns: 1, continuation: false, ref },
    ]);
    expect(await again.session(ref)).toMatchObject({ file: ref.id });
    const second = await store.create();
    await second.journal.close();
    expect(second.ref.id).not.toBe(ref.id);
  });

  it('makes a folder only when it is not there and its parent is', async () => {
    const at = await root();
    await diskFiles.makeFolder(`${at}/one`);

    await expect(diskFiles.makeFolder(`${at}/one`)).rejects.toSatisfy((error) =>
      hasCode(error, 'EEXIST'),
    );
    await expect(diskFiles.makeFolder(`${at}/gone/two`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOENT'),
    );
    expect(await diskFiles.kind(`${at}/gone`)).toBeUndefined();
  });

  it('writes a file only when it is not there, and tells what a path leads to', async () => {
    const at = await root();
    await diskFiles.writeNew(`${at}/file`, utf8('first'));

    await expect(diskFiles.writeNew(`${at}/file`, utf8('second'))).rejects.toSatisfy((error) =>
      hasCode(error, 'EEXIST'),
    );
    expect(new TextDecoder().decode(await diskFiles.read(`${at}/file`))).toBe('first');
    expect(await diskFiles.kind(`${at}/file`)).toBe('file');
    expect(await diskFiles.kind(at)).toBe('folder');
    expect(await diskFiles.kind(`${at}/nothing`)).toBeUndefined();
    expect([...(await diskFiles.list(at))]).toEqual(['file']);
    // Forcing a folder works, or does nothing where the system cannot do it.
    await expect(diskFiles.forceFolder(at)).resolves.toBeUndefined();
    // A folder that is not there is a failure everywhere.
    await expect(diskFiles.forceFolder(`${at}/nothing`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOENT'),
    );
  });

  it('still lists and reads a chat whose writer is in the middle of a line', async () => {
    const at = await root();
    const store = new Store({ files: diskFiles, root: at, workspace: WORKSPACE });
    const { ref, journal } = await store.create();
    await journal.append('turn-start', start(0));
    await journal.append('turn-end', reply(0));
    await journal.close();
    const path = `${at}/1/${WORKSPACE}/journals/${ref.id}/journal.jsonl`;
    await writeFile(path, '{"seq":3,"t":"turn-st', { flag: 'a' });

    expect((await store.list()).map((row) => row.kind)).toEqual(['chat']);
    expect(await store.session(ref)).toMatchObject({ file: ref.id });
  });

  it('does not go through a link to a folder, as a chat or as a generation', async (context) => {
    const at = await root();
    const outside = await root();
    const inside = new Store({ files: diskFiles, root: at, workspace: WORKSPACE });
    const { ref, journal } = await inside.create();
    await journal.append('turn-start', start(0, 'inside'));
    await journal.close();
    // A whole store elsewhere, with a chat of the same id.
    const elsewhere = new Store({
      files: diskFiles,
      root: outside,
      workspace: WORKSPACE,
      newId: () => 'e'.repeat(32),
    });
    const other = await elsewhere.create();
    await other.journal.append('turn-start', start(0, 'outside'));
    await other.journal.close();
    const linked = `${at}/1/${WORKSPACE}/journals/${'e'.repeat(32)}`;
    try {
      // A junction on Windows, where it needs no special right; a link elsewhere.
      await symlink(`${outside}/1/${WORKSPACE}/journals/${'e'.repeat(32)}`, linked, 'junction');
    } catch (error) {
      if (hasCode(error, 'EPERM')) {
        context.skip();
      }
      throw error;
    }

    expect(await diskFiles.kind(linked)).toBe('link');
    expect((await inside.list()).map((row) => row.id)).toEqual([ref.id]);
    expect(await inside.session({ ...ref, id: 'e'.repeat(32) })).toStrictEqual({
      why: 'not-found',
    });

    // And a generation that is a link to that other store is no generation.
    await symlink(`${outside}/1`, `${at}/2`, 'junction');
    expect(await inside.generation()).toBe(1);
    expect((await inside.list()).map((row) => row.id)).toEqual([ref.id]);
  });

  it.each<[string, (at: string) => string, boolean]>([
    ['the only generation', (at) => `${at}/1`, false],
    ['the workspace', (at) => `${at}/1/${WORKSPACE}`, true],
    ['the journals', (at) => `${at}/1/${WORKSPACE}/journals`, true],
    ['the deletions', (at) => `${at}/1/${WORKSPACE}/deleted`, true],
  ])('reads nothing through a link in place of the folder of %s', async (name, place, damaged) => {
    // A whole store elsewhere, with a chat in it.
    const outside = await root();
    const elsewhere = new Store({
      files: diskFiles,
      root: outside,
      workspace: WORKSPACE,
      newId: () => 'e'.repeat(32),
    });
    const other = await elsewhere.create();
    await other.journal.append('turn-start', start(0, 'outside'));
    await other.journal.close();
    // This store, with every folder on the way real, except the one that is linked.
    const at = await root();
    const path = place(at);
    const target = path.replace(at, outside);
    for (const folder of [
      `${at}/1`,
      `${at}/1/${WORKSPACE}`,
      `${at}/1/${WORKSPACE}/journals`,
      `${at}/1/${WORKSPACE}/deleted`,
    ]) {
      if (folder === path) {
        await symlink(target, path, 'junction');
        break;
      }
      await diskFiles.makeFolder(folder);
    }
    const store = new Store({ files: diskFiles, root: at, workspace: WORKSPACE });
    const ref = { generation: 1, workspace: WORKSPACE, id: 'e'.repeat(32) };
    expect(await diskFiles.kind(path)).toBe('link');

    if (damaged) {
      await expect(store.list(), name).rejects.toBeInstanceOf(StoreDamaged);
      if (name !== 'the deletions') {
        await expect(store.session(ref), name).rejects.toBeInstanceOf(StoreDamaged);
      }
      await expect(store.create(), name).rejects.toBeInstanceOf(StoreDamaged);
    } else {
      // A link with the name of a generation is no generation at all.
      expect(await store.list()).toEqual([]);
      expect(await store.session(ref)).toStrictEqual({ why: 'not-found' });
      await expect(store.create()).rejects.toBeInstanceOf(StoreDamaged);
    }
    // Nothing was made behind the link.
    expect((await elsewhere.read()).journals.map((journal) => journal.id)).toEqual([
      'e'.repeat(32),
    ]);
  });

  it('goes through a link that another program puts in place between the asking and the reading', async () => {
    // What the checks of folders and files do not give: they are two steps.
    // The store is for programs that work together.
    const { files, store } = memory();
    put(files, A, { journal: journalBytes(A) });
    const path = `${HOME}/journals/${A}/journal.jsonl`;
    files.before = (step) => {
      if (step === `read ${path}`) {
        files.entries.set(path, { kind: 'link', bytes: journalBytes(A) });
      }
    };

    expect(await store.session({ generation: 1, workspace: WORKSPACE, id: A })).toMatchObject({
      file: A,
    });
  });

  it('tells a link as a link and does not follow it', async (context) => {
    const at = await root();
    await writeFile(`${at}/target`, 'x');
    try {
      await symlink(`${at}/target`, `${at}/link`);
    } catch (error) {
      // Making a link needs a right that this user may not have on Windows.
      if (hasCode(error, 'EPERM')) {
        context.skip();
      }
      throw error;
    }

    expect(await diskFiles.kind(`${at}/link`)).toBe('link');
  });

  it('does not open a journal file that is there', async () => {
    const at = await root();
    const file = await diskFiles.openNew(`${at}/journal.jsonl`);
    await file.close();

    await expect(diskFiles.openNew(`${at}/journal.jsonl`)).rejects.toSatisfy((error) =>
      hasCode(error, 'EEXIST'),
    );
  });
});
