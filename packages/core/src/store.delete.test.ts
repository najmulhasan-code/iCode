import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Journal, readJournal } from './journal.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreRefusal, StoreRemoved } from './store.js';
import { diskFiles } from './storeFiles.js';
import { readDeletion } from './storeRules.js';
import { MemoryFiles } from './testing/memoryFiles.js';

const ROOT = '/store';
const WORKSPACE = 'a'.repeat(64);
const HOME = `${ROOT}/1/${WORKSPACE}`;
const id = (letter: string): string => letter.repeat(32);
const A = id('a');
const B = id('b');
const C = id('c');
const D = id('d');

const REQUEST = { adapter: 'scripted', builder: 1 };
const start = (turn: number) =>
  turnStartBody({ turn, user: `question ${String(turn)}`, request: REQUEST });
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
    now: () => 1_700_000_000_000,
    newId: () => left.shift() ?? 'f'.repeat(32),
  });
  return { files, store };
}

async function turn(journal: Journal, number: number): Promise<void> {
  await journal.append('turn-start', start(number));
  await journal.append('turn-end', reply(number));
}

/** A sealed chat with one finished turn, made by a process that then went away. */
async function saved(files: MemoryFiles, name: string): Promise<ChatRef> {
  const { ref, journal } = await memory([name], files).store.create();
  await turn(journal, 0);
  await journal.append('sealed', {});
  await journal.close();
  return ref;
}

const listed = async (store: Store) => (await store.list()).map((row) => row.id);
const recordIn = (files: MemoryFiles, name: string) =>
  readDeletion(
    JSON.parse(
      new TextDecoder().decode(files.bytes(`${HOME}/deleted/${name}/record.json`)),
    ) as unknown,
  );

describe('deleting a chat', () => {
  it('takes it out of the list with a record in a folder of its own, and removes nothing', async () => {
    const files = new MemoryFiles(ROOT);
    const kept = await saved(files, A);
    const chosen = await saved(files, B);
    const { store } = memory([C], files);
    const journal = files.bytes(`${HOME}/journals/${B}/journal.jsonl`);

    expect(await store.delete(chosen)).toStrictEqual({ deleted: true });

    expect(await listed(store)).toEqual([kept.id]);
    expect(recordIn(files, C)).toStrictEqual({ file: B, lineage: [], at: 1_700_000_000_000 });
    expect(files.bytes(`${HOME}/journals/${B}/journal.jsonl`)).toBe(journal);
    // Another store sees the same.
    expect(await listed(memory([], files).store)).toEqual([A]);
  });

  it('makes the marker only after the record and every folder on the way were forced', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B], files);
    files.log.length = 0;

    await store.delete(chosen);

    const folder = `${HOME}/deleted/${B}`;
    expect(files.log.slice(files.log.indexOf(`makeFolder ${folder}`))).toEqual([
      `makeFolder ${folder}`,
      // Written and forced in one step.
      `writeNew ${folder}/record.json`,
      `forceFolder ${ROOT}`,
      `forceFolder ${ROOT}/1`,
      `forceFolder ${HOME}`,
      `forceFolder ${HOME}/deleted`,
      `forceFolder ${folder}`,
      `writeNew ${folder}/ready`,
      `forceFolder ${folder}`,
      // A last look: whether all saved chats were removed meanwhile.
      `list ${ROOT}`,
      `kind ${ROOT}/1`,
    ]);
  });

  it('keeps the file a deleted copy was made from out of the list, by the lineage in the record', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files, A);
    const { store } = memory([B, C], files);
    const copy = await store.continue(source);
    if ('why' in copy) {
      throw new Error(copy.why);
    }
    await turn(copy.journal, 1);
    await copy.journal.append('sealed', {});
    await copy.journal.close();
    const old = readJournal(files.bytes(`${HOME}/journals/${A}/journal.jsonl`) ?? new Uint8Array());

    expect(await store.delete(copy.ref)).toStrictEqual({ deleted: true });

    expect(recordIn(files, C)).toMatchObject({
      file: B,
      lineage: [{ file: A, seq: 2, sum: old.sums[2] }],
    });
    expect(await listed(store)).toEqual([]);
  });

  it('leaves a chat that was continued from the deleted one', async () => {
    const files = new MemoryFiles(ROOT);
    const source = await saved(files, A);
    // The source gains a turn in its own window after it was copied, so both are rows.
    const { store } = memory([B, C], files);
    const copy = await store.continue(source);
    if ('why' in copy) {
      throw new Error(copy.why);
    }
    await turn(copy.journal, 1);
    await copy.journal.close();

    expect(await listed(store)).toEqual([B]);
    expect(await store.delete(source)).toStrictEqual({ why: 'not-found' });
    expect(await store.delete(copy.ref)).toStrictEqual({ deleted: true });
    expect(await listed(store)).toEqual([]);
  });

  it('deletes a file that cannot be used, with a record that holds no lineage', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    files.put(`${HOME}/journals/${A}/journal.jsonl`, new TextEncoder().encode('no journal\n'));
    const { store } = memory([B], files);
    expect((await store.list()).map((row) => row.kind)).toEqual(['unusable']);

    expect(await store.delete(chosen)).toStrictEqual({ deleted: true });

    expect(recordIn(files, B)).toMatchObject({ file: A, lineage: [] });
    expect(await listed(store)).toEqual([]);
  });

  it('deletes nothing that is no row of the list, and makes nothing on the disk', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B, C, D], files);
    // A chat without a turn is in no list.
    const empty = await store.create();
    await empty.journal.close();
    const before = files.paths();

    expect(await store.delete(empty.ref)).toStrictEqual({ why: 'not-found' });
    expect(await store.delete({ ...chosen, id: D })).toStrictEqual({ why: 'not-found' });
    expect(files.paths()).toEqual(before);

    // And a chat is deleted once.
    expect(await store.delete(chosen)).toStrictEqual({ deleted: true });
    const after = files.paths();
    expect(await store.delete(chosen)).toStrictEqual({ why: 'not-found' });
    expect(files.paths()).toEqual(after);
  });

  it('does not look up a name of another generation in the present one', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B], files);

    expect(await store.delete({ ...chosen, generation: 2 })).toStrictEqual({ why: 'removed' });
    files.entries.set(`${ROOT}/2`, { kind: 'folder' });
    expect(await store.delete(chosen)).toStrictEqual({ why: 'removed' });
    expect(files.paths().filter((path) => /\/deleted\/./.test(path))).toEqual([]);
  });

  it('refuses a name of another workspace, or one that is no name of a chat', async () => {
    const { store } = memory([]);

    await expect(store.delete({ generation: 1, workspace: 'b'.repeat(64), id: A })).rejects.toThrow(
      StoreRefusal,
    );
    await expect(store.delete({ generation: 1, workspace: WORKSPACE, id: '../x' })).rejects.toThrow(
      StoreRefusal,
    );
  });

  it('deletes nothing when a step before the marker fails, and holds when a later one does', async () => {
    const clean = new MemoryFiles(ROOT);
    const cleanChosen = await saved(clean, A);
    clean.log.length = 0;
    await memory([B], clean).store.delete(cleanChosen);
    const from = clean.log.indexOf(`makeFolder ${HOME}/deleted/${B}`);
    const steps = clean.log.slice(from);
    const marker = steps.indexOf(`writeNew ${HOME}/deleted/${B}/ready`);
    expect(steps.length).toBe(11);

    for (const [place, failing] of steps.entries()) {
      const files = new MemoryFiles(ROOT);
      const chosen = await saved(files, A);
      const { store } = memory([B, C], files);
      files.log.length = 0;
      files.before = () => {
        if (files.log.length - 1 === from + place) {
          throw new Error(`failed at step ${String(place)}: ${failing}`);
        }
      };
      const label = `${String(place)} ${failing}`;

      await expect(store.delete(chosen), label).rejects.toThrow('failed at step');

      expect(await listed(store), label).toEqual(place > marker ? [] : [A]);
      // Asking again deletes it, in another folder, when it was not deleted.
      expect(await store.delete(chosen), label).toStrictEqual(
        place > marker ? { why: 'not-found' } : { deleted: true },
      );
      expect(await listed(store), label).toEqual([]);
    }
  });

  it('holds when the marker is made and the making of it is then told as failed', async () => {
    // On a disk, a marker can be there though forcing or closing it failed.
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B, C], files);
    const marker = `${HOME}/deleted/${B}/ready`;
    files.before = (step) => {
      if (step === `writeNew ${marker}`) {
        files.put(marker, new Uint8Array());
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
    };

    await expect(store.delete(chosen)).rejects.toThrow('EIO');

    expect(await listed(store)).toEqual([]);
    expect(await store.delete(chosen)).toStrictEqual({ why: 'not-found' });
  });

  it('holds when two windows delete the same chat at once', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const first = memory([B], files).store;
    const second = memory([C], files).store;
    let played = false;
    // The second window deletes the chat just before the first writes its record.
    files.before = async (step) => {
      if (!played && step === `writeNew ${HOME}/deleted/${B}/record.json`) {
        played = true;
        expect(await second.delete(chosen)).toStrictEqual({ deleted: true });
      }
    };

    expect(await first.delete(chosen)).toStrictEqual({ deleted: true });

    expect(recordIn(files, B)).toMatchObject({ file: A });
    expect(recordIn(files, C)).toMatchObject({ file: A });
    expect(await listed(first)).toEqual([]);
  });

  it('tells that all saved chats were removed when the generation goes while it works', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B], files);
    files.before = (step) => {
      if (step === `writeNew ${HOME}/deleted/${B}/record.json`) {
        files.removeTree(`${ROOT}/1`);
      }
    };

    await expect(store.delete(chosen)).rejects.toThrow(StoreRemoved);
  });

  it('tells that all saved chats were removed when a new generation is there at the end', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B], files);
    files.before = (step) => {
      if (step === `writeNew ${HOME}/deleted/${B}/ready`) {
        files.entries.set(`${ROOT}/2`, { kind: 'folder' });
      }
    };

    await expect(store.delete(chosen)).rejects.toThrow(StoreRemoved);
  });
});

describe('deleting a chat on a real disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('is seen by another store, and the journal stays where it is', async () => {
    const root = (await mkdtemp(join(tmpdir(), 'icode-store-'))).replaceAll('\\', '/');
    folders.push(root);
    const store = new Store({ files: diskFiles, root, workspace: WORKSPACE });
    const { ref, journal } = await store.create();
    await turn(journal, 0);
    await journal.close();
    const other = await store.create();
    await turn(other.journal, 0);
    await other.journal.close();

    expect(await store.delete(ref)).toStrictEqual({ deleted: true });

    const again = new Store({ files: diskFiles, root, workspace: WORKSPACE });
    expect((await again.list()).map((row) => row.id)).toEqual([other.ref.id]);
    expect(await again.session(ref)).toMatchObject({ file: ref.id });
  });
});
