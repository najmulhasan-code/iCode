import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Journal, encodeLine, readJournal } from './journal.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreRefusal, StoreRemoved } from './store.js';
import { diskFiles } from './storeFiles.js';
import { deletionRecord, readStoreHeader, storeHeaderBody } from './storeRules.js';
import { MemoryFiles, type Step } from './testing/memoryFiles.js';

const ROOT = '/store';
const WORKSPACE = 'a'.repeat(64);
const HOME = `${ROOT}/1/${WORKSPACE}`;
const id = (letter: string): string => letter.repeat(32);
const A = id('a');
const B = id('b');
const C = id('c');
const D = id('d');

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
function memory(ids: readonly string[], files = new MemoryFiles(ROOT)) {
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

/** Adds whole turns to a journal. */
async function turns(journal: Journal, from: number, count: number): Promise<void> {
  for (let turn = from; turn < from + count; turn += 1) {
    await journal.append('turn-start', start(turn));
    await journal.append('turn-end', reply(turn));
  }
}

/** A chat with one finished turn, made by a process that then went away. */
async function saved(files: MemoryFiles, name = A, seal = true): Promise<ChatRef> {
  const { ref, journal } = await memory([name], files).store.create();
  await turns(journal, 0, 1);
  if (seal) {
    await journal.append('sealed', {});
  }
  await journal.close();
  return ref;
}

const journalOf = (files: MemoryFiles, name: string) =>
  readJournal(files.bytes(`${HOME}/journals/${name}/journal.jsonl`) ?? new Uint8Array());
const kinds = (files: MemoryFiles, name: string) =>
  journalOf(files, name).records.map((record) => record.t);
const listed = async (store: Store) => (await store.list()).map((row) => row.id);

function continuing(result: Awaited<ReturnType<Store['continue']>>) {
  if ('why' in result) {
    throw new Error(`refused: ${result.why}`);
  }
  return result;
}

describe('going on with a chat in a new file', () => {
  it('copies its lines into a file of its own and leaves the old one as it is', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const before = files.bytes(`${HOME}/journals/${A}/journal.jsonl`);
    const { store } = memory([B], files);

    const { ref, journal } = continuing(await store.continue(source));

    expect(ref).toStrictEqual({ generation: 1, workspace: WORKSPACE, id: B });
    expect(files.bytes(`${HOME}/journals/${A}/journal.jsonl`)).toBe(before);
    expect(kinds(files, B)).toEqual(['header', 'turn-start', 'turn-end']);
    const old = journalOf(files, A);
    expect(
      journalOf(files, B)
        .records.slice(1)
        .map((record) => record.body),
    ).toEqual(old.records.slice(1, 3).map((record) => record.body));
    expect(readStoreHeader(journalOf(files, B).records[0]?.body ?? {})).toStrictEqual({
      file: B,
      // The old file ends, a seal aside, at its second line.
      lineage: [{ file: A, seq: 2, sum: old.sums[2] }],
      start: 2,
      app: '0.1.0',
      at: 1_700_000_000_000,
    });
    // The new file is open, and takes the next turn.
    await turns(journal, 1, 1);
    expect(kinds(files, B)).toHaveLength(5);
  });

  it('puts the new chat in the list in place of the old one', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    expect(await listed(store)).toEqual([A]);

    const { ref } = continuing(await store.continue(source));

    expect(await store.list()).toStrictEqual([
      { id: B, kind: 'chat', first: 'question 0', turns: 1, continuation: true, ref },
    ]);
    const session = await store.session(ref);
    expect('messages' in session && session.messages).toHaveLength(2);
  });

  it('makes the marker only after all the lines were forced to disk once', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    files.log.length = 0;

    continuing(await store.continue(source));

    const folder = `${HOME}/journals/${B}`;
    const steps = files.log.slice(files.log.indexOf(`makeFolder ${folder}`));
    expect(steps.filter((step) => step.startsWith('sync'))).toEqual([
      `sync ${folder}/journal.jsonl`,
    ]);
    expect(steps.indexOf(`sync ${folder}/journal.jsonl`)).toBeLessThan(
      steps.indexOf(`writeNew ${folder}/ready`),
    );
    expect(steps.filter((step) => step.startsWith('write ')).length).toBe(3);
    expect(steps.slice(-9)).toEqual([
      // The whole way to its folder, from the root down.
      `forceFolder ${ROOT}`,
      `forceFolder ${ROOT}/1`,
      `forceFolder ${HOME}`,
      `forceFolder ${HOME}/journals`,
      `forceFolder ${folder}`,
      `writeNew ${folder}/ready`,
      `forceFolder ${folder}`,
      `list ${ROOT}`,
      `kind ${ROOT}/1`,
    ]);
  });

  it('judges and copies the source from one reading, and writes nothing to it or beside it', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    files.log.length = 0;

    continuing(await store.continue(source));

    const touching = files.log.filter((step) => step.includes(`journals/${A}`));
    // Once for the reading of the workspace, and once for the reading that
    // is judged and copied.
    expect(touching.filter((step) => step.startsWith('read '))).toHaveLength(2);
    expect(touching.filter((step) => !/^(read|kind) /.test(step))).toEqual([]);
    expect(files.paths().filter((path) => path.includes(`journals/${A}`))).toHaveLength(3);
  });

  it.each([
    ['sealed, as interrupted by a stopped core', true, 'core-stopped'],
    ['not sealed, as copied, since its writer may still be running it', false, 'copied'],
  ])('closes a turn that was open in a source that is %s', async (_name, sealed, why) => {
    const files = new MemoryFiles(ROOT);
    const made = await memory([A], files).store.create();
    await turns(made.journal, 0, 1);
    await made.journal.append('turn-start', start(1));
    if (sealed) {
      await made.journal.append('sealed', {});
    }
    const { store } = memory([B], files);

    const { ref, journal } = continuing(await store.continue(made.ref));

    expect(journalOf(files, B).records.at(-1)?.body).toEqual({
      turn: 1,
      outcome: 'interrupted',
      why,
    });
    const session = await store.session(ref);
    expect('messages' in session).toBe(true);
    expect('open' in session).toBe(false);
    // The next turn has the next number.
    await expect(journal.append('turn-start', start(2))).resolves.toMatchObject({ seq: 5 });
  });

  it('copies a source whose writer is in the middle of a line, without that line', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files, A, false);
    const path = `${HOME}/journals/${A}/journal.jsonl`;
    const whole = files.bytes(path) ?? new Uint8Array();
    files.put(path, Buffer.concat([whole, Buffer.from('{"seq":3,"t":"turn-st')]));
    const { store } = memory([B], files);

    continuing(await store.continue(source));

    expect(kinds(files, B)).toEqual(['header', 'turn-start', 'turn-end']);
    expect(await listed(store)).toEqual([B]);
  });

  it('copies what the source holds when it is copied, also what it gained since the list was read', async () => {
    const files = new MemoryFiles(ROOT);
    const made = await memory([A], files).store.create();
    await turns(made.journal, 0, 1);
    const { store } = memory([B], files);
    let reads = 0;
    // The writer of the source adds a turn between the reading of the
    // workspace and the reading that is copied.
    files.before = async (step) => {
      if (step === `read ${HOME}/journals/${A}/journal.jsonl`) {
        reads += 1;
        if (reads === 2) {
          files.before = () => undefined;
          await turns(made.journal, 1, 1);
        }
      }
    };

    continuing(await store.continue(made.ref));

    expect(kinds(files, B)).toHaveLength(5);
    expect(await listed(store)).toEqual([B]);
  });

  it('leaves the source a chat of its own when its writer goes on after the copy', async () => {
    const files = new MemoryFiles(ROOT);
    const made = await memory([A], files).store.create();
    await turns(made.journal, 0, 1);
    const { store } = memory([B], files);

    continuing(await store.continue(made.ref));
    expect(await listed(store)).toEqual([B]);
    await turns(made.journal, 1, 1);

    expect(await listed(store)).toEqual([A, B]);
  });

  it('goes on from a file that itself continues another, and keeps the whole descent', async () => {
    const files = new MemoryFiles(ROOT);
    const first = await saved(files);
    const second = continuing(await memory([B], files).store.continue(first));
    await turns(second.journal, 1, 1);
    await second.journal.append('sealed', {});
    await second.journal.close();
    const { store } = memory([C], files);

    const third = continuing(await store.continue(second.ref));

    const header = readStoreHeader(journalOf(files, C).records[0]?.body ?? {});
    expect(typeof header === 'object' && header.lineage.map((entry) => entry.file)).toEqual([A, B]);
    expect(typeof header === 'object' && header.start).toBe(4);
    expect(await listed(store)).toEqual([C]);
    expect((await store.list())[0]).toMatchObject({ turns: 2, continuation: true, ref: third.ref });
  });

  it('is done twice when two windows do it at the same moment, and both are chats', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const first = memory([B], files).store;
    const second = memory([C], files).store;
    let played = false;
    // The second window goes on with the chat while the first one is
    // between its reading and the making of its file.
    files.before = async (step) => {
      if (step === `makeFolder ${HOME}/journals/${B}` && !played) {
        played = true;
        continuing(await second.continue(source));
      }
    };

    continuing(await first.continue(source));

    expect(played).toBe(true);
    expect(await listed(first)).toEqual([B, C]);
  });

  it('is not seen by another process before its marker is there, and until then the source is in the list', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    const other = memory([], files).store;
    const seen: [Step, string[]][] = [];
    let looking = false;
    files.before = async (step) => {
      if (!looking && (step.includes(`journals/${B}`) || step.startsWith('forceFolder'))) {
        looking = true;
        seen.push([step, await listed(other)]);
        looking = false;
      }
    };

    continuing(await store.continue(source));

    const marker = seen.findIndex(([step]) => step === `writeNew ${HOME}/journals/${B}/ready`);
    expect(marker).toBeGreaterThan(5);
    for (const [step, list] of seen.slice(0, marker + 1)) {
      expect(list, step).toEqual([A]);
    }
    for (const [step, list] of seen.slice(marker + 1)) {
      expect(list, step).toEqual([B]);
    }
    expect(seen.length - marker - 1).toBe(1);
  });

  it('leaves the source in the list when any one step of making the new file fails', async () => {
    const clean = new MemoryFiles(ROOT);
    const cleanSource = await saved(clean);
    clean.log.length = 0;
    continuing(await memory([B], clean).store.continue(cleanSource));
    const from = clean.log.indexOf(`makeFolder ${HOME}/journals/${B}`);
    const steps = clean.log.slice(from);
    const marker = steps.indexOf(`writeNew ${HOME}/journals/${B}/ready`);
    expect(steps.length).toBe(15);

    for (const [place, failing] of steps.entries()) {
      const files = new MemoryFiles(ROOT);
      const source = await saved(files);
      const { store } = memory([B, C], files);
      files.log.length = 0;
      files.before = () => {
        if (files.log.length - 1 === from + place) {
          throw new Error(`failed at step ${String(place)}: ${failing}`);
        }
      };
      const label = `${String(place)} ${failing}`;

      await expect(store.continue(source), label).rejects.toThrow();

      // A start with lines is not settled when a write fails: the file is
      // given up. Before the marker is there, the source is in the list.
      // After it, the copy counts, holds the same turns, and is in its place.
      expect(await listed(store), label).toEqual(place > marker ? [B] : [A]);
      if (place > 1) {
        expect(files.log, label).toContain(`close ${HOME}/journals/${B}/journal.jsonl`);
      }
      // Trying again gives another file, from the chat that is in the list.
      const again = await store.continue(place > marker ? { ...source, id: B } : source);
      expect('ref' in again && again.ref.id, label).toBe(C);
      expect(await listed(store), label).toEqual([C]);
    }
  });

  it('says where the chat went when it is asked again after a failure past the marker', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    let forced = 0;
    files.before = (step) => {
      // The folder of the copy is forced once before its marker and once after.
      if (step === `forceFolder ${HOME}/journals/${B}`) {
        forced += 1;
        if (forced === 2) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
      }
    };

    await expect(store.continue(source)).rejects.toThrow('EIO');
    files.before = () => undefined;

    // The copy counts and is whole, and stands in place of the source.
    expect(await store.continue(source)).toStrictEqual({
      why: 'continued',
      by: [{ generation: 1, workspace: WORKSPACE, id: B }],
    });
    expect(kinds(files, B)).toEqual(['header', 'turn-start', 'turn-end']);
    expect(journalOf(files, B).end).toBe('clean');
  });

  it('makes a chat of its own when the source is deleted while it is done', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    let reads = 0;
    // Another window deletes the chat between the reading of the workspace
    // and the copy.
    files.before = (step) => {
      if (step === `read ${HOME}/journals/${A}/journal.jsonl`) {
        reads += 1;
        if (reads === 2) {
          files.entries.set(`${HOME}/deleted/${D}`, { kind: 'folder' });
          const record = new TextEncoder().encode(
            JSON.stringify(deletionRecord({ file: A, lineage: [] })),
          );
          files.entries.set(`${HOME}/deleted/${D}/record.json`, {
            kind: 'file',
            bytes: record,
            forced: record,
          });
          files.entries.set(`${HOME}/deleted/${D}/ready`, {
            kind: 'file',
            bytes: new Uint8Array(),
            forced: new Uint8Array(),
          });
        }
      }
    };

    const { ref, journal } = continuing(await store.continue(source));

    // The deletion took the file it named. The copy is another file, which
    // this window asked for: it is in the list, and can be written to and
    // deleted like any chat.
    expect(await listed(store)).toEqual([B]);
    await turns(journal, 1, 1);
    expect((await store.list())[0]).toMatchObject({ id: B, turns: 2, ref });
  });

  it('fails as removed when all saved chats are removed while it is done', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    files.before = (step) => {
      if (step === `forceFolder ${HOME}/journals`) {
        files.entries.set(`${ROOT}/2`, { kind: 'folder' });
      }
    };

    await expect(store.continue(source)).rejects.toBeInstanceOf(StoreRemoved);
  });

  it('fails as removed when the generation is gone before the new folder is made', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    files.before = (step) => {
      if (step === `makeFolder ${HOME}/journals/${B}`) {
        files.removeTree(`${ROOT}/1`);
      }
    };

    await expect(store.continue(source)).rejects.toBeInstanceOf(StoreRemoved);
  });
});

describe('a chat that cannot be gone on with', () => {
  const ref = (name: string, generation = 1): ChatRef => ({
    generation,
    workspace: WORKSPACE,
    id: name,
  });
  const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

  /** A store with one sealed chat, and what the folder of the journals looks like before. */
  async function withChat() {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files);
    const { store } = memory([B], files);
    return { files, store, source, before: files.paths() };
  }

  it('is not there', async () => {
    const { files, store, before } = await withChat();

    expect(await store.continue(ref(D))).toStrictEqual({ why: 'not-found' });
    expect(files.paths()).toEqual(before);
  });

  it('has no marker', async () => {
    const { files, store, before } = await withChat();
    files.entries.delete(`${HOME}/journals/${A}/ready`);

    expect(await store.continue(ref(A))).toStrictEqual({ why: 'not-found' });
    expect(files.paths()).toEqual(before.filter((path) => !path.endsWith(`${A}/ready`)));
  });

  it.each<[string, (files: MemoryFiles, path: string) => void, string]>([
    [
      'is damaged',
      (files, path) => {
        files.put(path, utf8('not a journal\n'));
      },
      'damaged',
    ],
    ['is gone though its marker is there', (files, path) => files.entries.delete(path), 'damaged'],
    [
      'has a first line that was changed, so that its check value no longer fits',
      (files, path) => {
        const text = new TextDecoder().decode(files.bytes(path));
        files.put(path, utf8(text.replace('"format":1', '"format":2')));
      },
      'damaged',
    ],
    [
      'is of a newer format',
      (files, path) => {
        const header = { ...storeHeaderBody({ file: A, lineage: [], start: 0 }), format: 2 };
        files.put(path, encodeLine({ seq: 0, t: 'header', body: header }, '').bytes);
      },
      'newer',
    ],
  ])('%s', async (_name, spoil, why) => {
    const { files, store, before } = await withChat();
    spoil(files, `${HOME}/journals/${A}/journal.jsonl`);

    expect(await store.continue(ref(A))).toStrictEqual({ why });
    expect(files.paths().filter((path) => path.includes(B))).toEqual([]);
    expect(before.length).toBeGreaterThan(0);
  });

  it('cannot be read just now', async () => {
    const { files, store } = await withChat();
    files.before = (step) => {
      if (step === `read ${HOME}/journals/${A}/journal.jsonl`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    expect(await store.continue(ref(A))).toStrictEqual({ why: 'damaged' });
    expect(files.paths().filter((path) => path.includes(B))).toEqual([]);
  });

  it('was deleted', async () => {
    const { files, store } = await withChat();
    files.entries.set(`${HOME}/deleted/${D}`, { kind: 'folder' });
    files.put(
      `${HOME}/deleted/${D}/record.json`,
      utf8(JSON.stringify(deletionRecord({ file: A, lineage: [] }))),
    );
    files.put(`${HOME}/deleted/${D}/ready`, new Uint8Array());

    expect(await store.continue(ref(A))).toStrictEqual({ why: 'deleted' });
    expect(files.paths().filter((path) => path.includes(`journals/${B}`))).toEqual([]);
  });

  it('was continued elsewhere, and the answer names the chats that continue it', async () => {
    const { store, source } = await withChat();
    const next = continuing(await store.continue(source));

    expect(await store.continue(source)).toStrictEqual({ why: 'continued', by: [next.ref] });
  });

  it('holds no turn, and so is in no list', async () => {
    const files = new MemoryFiles(ROOT);
    const empty = await memory([A], files).store.create();
    const { store } = memory([B], files);
    const before = files.paths();

    expect(await store.continue(empty.ref)).toStrictEqual({ why: 'not-found' });
    expect(files.paths()).toEqual(before);
  });

  it('was continued as often as a chat may be', async () => {
    const files = new MemoryFiles(ROOT);
    const lineage = Array.from({ length: 1000 }, (_item, index) => ({
      file: (index + 1).toString(16).padStart(32, '0'),
      seq: 1,
      sum: '0123456789abcdef',
    }));
    const header = { ...storeHeaderBody({ file: A, lineage, start: 0 }), format: 1 };
    let sum = '';
    const lines = [
      ['header', header],
      ['turn-start', start(0)],
      ['turn-end', reply(0)],
    ] as const;
    const bytes = Buffer.concat(
      lines.map(([t, body], seq) => {
        const line = encodeLine({ seq, t, body }, sum);
        sum = line.sum;
        return line.bytes;
      }),
    );
    for (const folder of [
      `${ROOT}/1`,
      HOME,
      `${HOME}/journals`,
      `${HOME}/deleted`,
      `${HOME}/journals/${A}`,
    ]) {
      files.entries.set(folder, { kind: 'folder' });
    }
    files.put(`${HOME}/journals/${A}/journal.jsonl`, bytes);
    files.put(`${HOME}/journals/${A}/ready`, new Uint8Array());
    const { store } = memory([B], files);
    const before = files.paths();

    expect(await store.continue(ref(A))).toStrictEqual({ why: 'lineage-full' });
    expect(files.paths()).toEqual(before);
  });

  it('is gone with all saved chats, removed between the reading of the workspace and the copy', async () => {
    const { files, store } = await withChat();
    files.before = (step) => {
      if (
        step === `kind ${HOME}/journals/${A}/journal.jsonl` ||
        step === `kind ${HOME}/journals/${A}`
      ) {
        if (
          files.log.filter((done) => done === `read ${HOME}/journals/${A}/journal.jsonl`).length ===
          1
        ) {
          files.removeTree(`${ROOT}/1`);
          files.entries.set(`${ROOT}/2`, { kind: 'folder' });
        }
      }
    };

    expect(await store.continue(ref(A))).toStrictEqual({ why: 'removed' });
  });

  it('has a link in place of its folder by the time it is copied', async () => {
    const { files, store } = await withChat();
    let done = false;
    files.before = (step) => {
      // Something else puts a link where the folder of the chat was, after
      // the workspace was read.
      if (step === `list ${HOME}/deleted` && !done) {
        done = true;
        files.entries.set(`${HOME}/journals/${A}`, { kind: 'link' });
      }
    };

    expect(await store.continue(ref(A))).toStrictEqual({ why: 'damaged' });
    expect(files.log.filter((step) => step.startsWith('read ') && step.includes(A))).toHaveLength(
      1,
    );
  });

  it('ends with the line that says saving stopped', async () => {
    const files = new MemoryFiles(ROOT);
    const made = await memory([A], files).store.create();
    await turns(made.journal, 0, 1);
    await made.journal.append('stopped', { why: 'setting' });
    const { store } = memory([B], files);

    expect(await store.continue(made.ref)).toStrictEqual({ why: 'stopped' });
    expect(files.paths().filter((path) => path.includes(`journals/${B}`))).toEqual([]);
  });

  it('has a name of another generation, which is never looked up in the present one', async () => {
    const { files, store } = await withChat();
    files.entries.set(`${ROOT}/2`, { kind: 'folder' });

    expect(await store.continue(ref(A, 1))).toStrictEqual({ why: 'removed' });
    expect(await store.continue(ref(A, 2))).toStrictEqual({ why: 'not-found' });
    expect(await store.continue(ref(A, 3))).toStrictEqual({ why: 'removed' });
  });

  it.each<[string, ChatRef]>([
    ['of another workspace', { generation: 1, workspace: 'b'.repeat(64), id: A }],
    [
      'with an id that would leave its folder',
      { generation: 1, workspace: WORKSPACE, id: '../../x' },
    ],
    ['with a generation that is no whole number', { generation: 1.5, workspace: WORKSPACE, id: A }],
  ])('is refused with a name %s, and nothing is touched', async (_name, bad) => {
    const { files, store } = await withChat();
    files.log.length = 0;

    await expect(store.continue(bad)).rejects.toBeInstanceOf(StoreRefusal);
    expect(files.log).toEqual([]);
  });

  it('is named once: what was checked is what is used', async () => {
    const { files, store } = await withChat();
    let asked = 0;
    const shifting = {
      workspace: WORKSPACE,
      generation: 1,
      get id() {
        asked += 1;
        return asked > 1 ? '../../../outside' : A;
      },
    };
    files.log.length = 0;

    continuing(await store.continue(shifting));

    expect(asked).toBe(1);
    expect(files.log.filter((step) => step.includes('..'))).toEqual([]);
  });
});

describe('going on with a chat on a real disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('copies a chat another store wrote, and both stores then see the new one', async () => {
    const at = (await mkdtemp(join(tmpdir(), 'icode-store-'))).replaceAll('\\', '/');
    folders.push(at);
    const first = new Store({ files: diskFiles, root: at, workspace: WORKSPACE });
    const made = await first.create();
    await turns(made.journal, 0, 2);
    await made.journal.append('turn-start', start(2, 'unanswered'));
    await made.journal.append('sealed', {});
    await made.journal.close();
    // Its writer was in the middle of nothing: but a stray half line is there.
    await writeFile(`${at}/1/${WORKSPACE}/journals/${made.ref.id}/journal.jsonl`, '{"seq":9', {
      flag: 'a',
    });

    const sourcePath = `${at}/1/${WORKSPACE}/journals/${made.ref.id}/journal.jsonl`;
    const sourceBefore = await diskFiles.read(sourcePath);
    const second = new Store({ files: diskFiles, root: at, workspace: WORKSPACE });
    const next = continuing(await second.continue(made.ref));
    // The source is as it was, to the byte.
    expect(Buffer.compare(await diskFiles.read(sourcePath), sourceBefore)).toBe(0);
    await next.journal.append('turn-start', start(3, 'after the restart'));
    await next.journal.append('turn-end', reply(3));
    await next.journal.close();

    expect((await first.list()).map((row) => [row.id, row.kind])).toEqual([[next.ref.id, 'chat']]);
    const session = await first.session(next.ref);
    expect('display' in session && session.display.map((entry) => entry.kind)).toEqual([
      'user',
      'reply',
      'user',
      'reply',
      'user',
      'notice',
      'user',
      'reply',
    ]);
    expect('messages' in session && session.messages).toHaveLength(6);
    expect(await second.continue(made.ref)).toStrictEqual({ why: 'continued', by: [next.ref] });
  });
});
