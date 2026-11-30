import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeLine, readJournal } from './journal.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreRefusal, StoreRemoved } from './store.js';
import { diskFiles, hasCode } from './storeFiles.js';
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
  it('is 1, and its folder is made, when there is none', async () => {
    const { files, store } = memory();

    expect(await store.generation()).toBe(1);
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/1/`]);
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

    // Neither counts, so the first generation is made.
    expect(await memory([], files).store.generation()).toBe(1);
    expect(files.entries.has(`${ROOT}/1`)).toBe(true);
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

  it('is the same for two processes that make the first one at the same moment', async () => {
    const files = new MemoryFiles(ROOT);
    const first = memory([], files).store;
    const second = memory([], files).store;
    let played = false;
    // The second process makes the folder between the first one's look and its making.
    files.before = async (step) => {
      if (step === `makeFolder ${ROOT}/1` && !played) {
        played = true;
        expect(await second.generation()).toBe(1);
      }
    };

    expect(await first.generation()).toBe(1);
    expect(played).toBe(true);
  });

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

  it('makes the marker only after the journal was forced to disk, and then forces the folders', async () => {
    const { files, store } = memory();

    await store.create();

    const folder = `${HOME}/journals/${A}`;
    const steps = files.log.slice(files.log.indexOf(`makeFolder ${folder}`));
    expect(steps).toEqual([
      `makeFolder ${folder}`,
      `openNew ${folder}/journal.jsonl`,
      `write ${folder}/journal.jsonl`,
      `sync ${folder}/journal.jsonl`,
      `forceFolder ${folder}`,
      `writeNew ${folder}/ready`,
      `forceFolder ${folder}`,
      `forceFolder ${HOME}/journals`,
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
    expect(seen.slice(marker + 1).map(([, count]) => count)).toEqual([1, 1]);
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

  it('leaves no chat behind when any one step fails, and the next chat gets another id', async () => {
    const clean = memory();
    await clean.store.create();
    const steps = clean.files.log.slice(
      clean.files.log.indexOf(`makeFolder ${HOME}/journals/${A}`),
    );
    expect(steps.length).toBe(8);

    for (const failing of steps) {
      const { files, store } = memory();
      let failed = false;
      files.before = (step) => {
        if (step === failing && !failed) {
          failed = true;
          throw new Error(`failed at ${failing}`);
        }
      };

      if (failing.startsWith('write ')) {
        // A write of the header that fails is settled by the journal: the
        // line is written again, and the chat is started.
        await expect(store.create(), failing).resolves.toMatchObject({ ref: { id: A } });
        expect(files.entries.has(`${HOME}/journals/${A}/ready`), failing).toBe(true);
        expect((await store.read()).journals, failing).toMatchObject([{ id: A, state: 'sound' }]);
        continue;
      }
      await expect(store.create(), failing).rejects.toThrow();

      const marker = files.entries.has(`${HOME}/journals/${A}/ready`);
      // The marker is the last thing made. Only a failure after it, in
      // forcing the folders, can leave a chat that counts though its
      // maker was told that it failed: nobody writes to it, and it holds
      // no turn, so it is in no list.
      const made = steps.indexOf(`writeNew ${HOME}/journals/${A}/ready`);
      expect(marker, failing).toBe(steps.indexOf(failing) > made);
      expect(await store.list(), failing).toEqual([]);
      // The journal file was closed, when it had been opened.
      if (steps.indexOf(failing) > 1) {
        expect(files.log, failing).toContain(`close ${HOME}/journals/${A}/journal.jsonl`);
      }
      expect((await store.create()).ref.id, failing).toBe(B);
    }
  });
});

describe('reading a workspace', () => {
  it('finds nothing, and makes nothing but the generation, where nothing was saved', async () => {
    const { files, store } = memory();

    expect(await store.read()).toStrictEqual({ generation: 1, journals: [], deletions: [] });
    expect(await store.list()).toEqual([]);
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/1/`]);
  });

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
      utf8(JSON.stringify(deletionRecord({ file: B, lineage: [], keeps: [] }))),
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
    putDeletion(
      files,
      C,
      utf8(JSON.stringify(deletionRecord({ file: A, lineage: [], keeps: [] }))),
    );

    expect((await store.list()).map((row) => row.id)).toEqual([B]);
  });

  it.each<[string, (files: MemoryFiles) => void]>([
    [
      'without its marker',
      (files) => {
        putDeletion(
          files,
          C,
          utf8(JSON.stringify(deletionRecord({ file: A, lineage: [], keeps: [] }))),
          false,
        );
      },
    ],
    [
      'without its record',
      (files) => {
        putDeletion(files, C, undefined);
      },
    ],
    [
      'whose record is half written',
      (files) => {
        putDeletion(
          files,
          C,
          utf8(JSON.stringify(deletionRecord({ file: A, lineage: [], keeps: [] })).slice(0, 30)),
        );
      },
    ],
    [
      'whose record is not valid',
      (files) => {
        putDeletion(files, C, utf8(JSON.stringify({ format: 1, file: A, lineage: [] })));
      },
    ],
    [
      'whose record is not text',
      (files) => {
        putDeletion(files, C, Uint8Array.from([0xff, 0xfe, 0x00]));
      },
    ],
    [
      'whose record is a link',
      (files) => {
        putDeletion(files, C, undefined);
        files.entries.set(`${HOME}/deleted/${C}/record.json`, {
          kind: 'link',
          bytes: utf8(JSON.stringify(deletionRecord({ file: A, lineage: [], keeps: [] }))),
        });
      },
    ],
    [
      'in a folder whose name is no id',
      (files) => {
        files.entries.set(`${HOME}/deleted/x`, { kind: 'folder' });
        files.put(
          `${HOME}/deleted/x/record.json`,
          utf8(JSON.stringify(deletionRecord({ file: A, lineage: [], keeps: [] }))),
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
    expect((await store.create()).ref.id).not.toBe(ref.id);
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
    await expect(diskFiles.forceFolder(at)).resolves.toBeUndefined();
    await expect(diskFiles.forceFolder(`${at}/nothing`)).resolves.toBeUndefined();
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
