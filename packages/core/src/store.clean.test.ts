import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Journal } from './journal.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreRefusal } from './store.js';
import { diskFiles, hasCode } from './storeFiles.js';
import { MemoryFiles } from './testing/memoryFiles.js';

const ROOT = '/store';
const WORKSPACE = 'a'.repeat(64);
const HOME = `${ROOT}/1/${WORKSPACE}`;
const id = (letter: string): string => letter.repeat(32);
const A = id('a');
const B = id('b');
const C = id('c');
const D = id('d');
const E = id('e');

const REQUEST = { adapter: 'scripted', builder: 1 };

/** A store on a disk in memory, with ids given in order. */
function memory(ids: readonly string[], files = new MemoryFiles(ROOT)) {
  const left = [...ids];
  const store = new Store({
    files,
    root: ROOT,
    workspace: WORKSPACE,
    newId: () => left.shift() ?? 'f'.repeat(32),
  });
  return { files, store };
}

async function turn(journal: Journal, number: number): Promise<void> {
  await journal.append(
    'turn-start',
    turnStartBody({ turn: number, user: `question ${String(number)}`, request: REQUEST }),
  );
  await journal.append(
    'turn-end',
    turnEndBody({
      turn: number,
      outcome: 'reply',
      stopReason: 'end',
      text: 'answer',
      parts: [{ kind: 'text', text: 'answer' }],
    }),
  );
}

/** A chat with one finished turn, made by a process that then went away. */
async function saved(files: MemoryFiles, name: string, seal = true): Promise<ChatRef> {
  const { ref, journal } = await memory([name], files).store.create();
  await turn(journal, 0);
  if (seal) {
    await journal.append('sealed', {});
  }
  await journal.close();
  return ref;
}

/** A sealed copy of `source` with one more turn. */
async function copied(
  files: MemoryFiles,
  source: ChatRef,
  name: string,
  number = 1,
): Promise<ChatRef> {
  const copy = await memory([name], files).store.continue(source);
  if ('why' in copy) {
    throw new Error(copy.why);
  }
  await turn(copy.journal, number);
  await copy.journal.append('sealed', {});
  await copy.journal.close();
  return copy.ref;
}

const listed = async (store: Store) => (await store.list()).map((row) => row.id);
const inFolder = (files: MemoryFiles, name: string) =>
  files
    .paths()
    .filter((path) => path.startsWith(`${HOME}/journals/${name}/`))
    .map((path) => path.slice(`${HOME}/journals/${name}/`.length))
    .filter((path) => path !== '');

describe('removing what deleted chats no longer need', () => {
  it('empties the folder of a deleted chat that is sealed, and keeps the folder', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    await saved(files, B);
    const { store } = memory([C, D], files);
    await store.delete(chosen);
    files.log.length = 0;

    expect(await store.clean()).toStrictEqual({ removed: [A], failed: [] });

    const folder = `${HOME}/journals/${A}`;
    expect(files.log.filter((step) => step.includes(`/journals/${A}`)).slice(-4)).toEqual([
      // The journal first and the marker after it.
      `remove ${folder}/journal.jsonl`,
      `forceFolder ${folder}`,
      `remove ${folder}/ready`,
      `forceFolder ${folder}`,
    ]);
    expect(files.paths()).toContain(`${folder}/`);
    expect(inFolder(files, A)).toEqual([]);
    expect(inFolder(files, B)).toEqual(['journal.jsonl', 'ready']);
    expect(await listed(store)).toEqual([B]);
    // The record of the deletion stays, and the id is not given out again.
    expect(files.paths()).toContain(`${HOME}/deleted/${C}/record.json`);
    expect(await store.clean()).toStrictEqual({ removed: [], failed: [] });
  });

  it('empties the older files of a deleted chat, which nothing in the list needs', async () => {
    const files = new MemoryFiles(ROOT);
    const first = await saved(files, A);
    const second = await copied(files, first, B);
    const third = await copied(files, second, C, 2);
    const { store } = memory([D], files);
    await store.delete(third);

    expect(await store.clean()).toStrictEqual({ removed: [A, B, C], failed: [] });

    expect(await listed(store)).toEqual([]);
    for (const name of [A, B, C]) {
      expect(inFolder(files, name)).toEqual([]);
    }
  });

  it('does not touch an older file that has gained a turn since: it is a chat of its own', async () => {
    const files = new MemoryFiles(ROOT);
    // The source is not sealed: its window goes on writing after the copy.
    const first = memory([A], files);
    const made = await first.store.create();
    await turn(made.journal, 0);
    const copy = await copied(files, made.ref, B);
    await turn(made.journal, 1);
    await made.journal.append('sealed', {});
    await made.journal.close();
    const { store } = memory([C], files);
    await store.delete(copy);

    expect(await store.clean()).toStrictEqual({ removed: [B], failed: [] });

    expect(await listed(store)).toEqual([A]);
    expect(inFolder(files, A)).toEqual(['journal.jsonl', 'ready']);
  });

  it('leaves a deleted file that is not sealed, unless this process says it has closed it', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A, false);
    const { store } = memory([B], files);
    await store.delete(chosen);

    // Its window may still be writing to it.
    expect(await store.clean()).toStrictEqual({ removed: [], failed: [] });
    expect(inFolder(files, A)).toEqual(['journal.jsonl', 'ready']);

    expect(await store.clean([chosen])).toStrictEqual({ removed: [A], failed: [] });
    expect(inFolder(files, A)).toEqual([]);
  });

  it('takes a closed journal by its whole name: one of an older generation says nothing', async () => {
    const files = new MemoryFiles(ROOT);
    // Closed by this process in the first generation.
    const old = await saved(files, A, false);
    // All chats were removed since, and another window writes a chat with the same id.
    files.entries.set(`${ROOT}/2`, { kind: 'folder' });
    const other = await memory([A], files).store.create();
    await turn(other.journal, 0);
    expect(other.ref).toStrictEqual({ ...old, generation: 2 });
    const { store } = memory([B], files);
    await store.delete(other.ref);
    const folder = `${ROOT}/2/${WORKSPACE}/journals/${A}`;

    expect(await store.clean([old])).toStrictEqual({ removed: [], failed: [] });
    expect(files.paths()).toContain(`${folder}/journal.jsonl`);
    expect(files.paths()).toContain(`${folder}/ready`);

    // Its own writer, once it has closed it, names it as it is now.
    await other.journal.close();
    expect(await store.clean([other.ref])).toStrictEqual({ removed: [A], failed: [] });
    expect(files.paths()).not.toContain(`${folder}/journal.jsonl`);
  });

  it('refuses a closed journal of another workspace, or one that is named by no id', async () => {
    const { store } = memory([]);

    await expect(
      store.clean([{ generation: 1, workspace: 'b'.repeat(64), id: A }]),
    ).rejects.toThrow(StoreRefusal);
    await expect(
      store.clean([{ generation: 1, workspace: WORKSPACE, id: '../x' }]),
    ).rejects.toThrow(StoreRefusal);
  });

  it('empties nothing for being named as closed when it is not deleted', async () => {
    const files = new MemoryFiles(ROOT);
    const open = await saved(files, A, false);
    const sealed = await saved(files, B);
    const { store } = memory([], files);

    expect(await store.clean([open, sealed])).toStrictEqual({ removed: [], failed: [] });
    expect(await listed(store)).toEqual([A, B]);
  });

  it('decides by a reading taken just before, and leaves a file that has changed', async () => {
    const files = new MemoryFiles(ROOT);
    const first = await saved(files, A);
    const copy = await copied(files, first, B);
    const { store } = memory([C], files);
    await store.delete(copy);
    const path = `${HOME}/journals/${A}/journal.jsonl`;
    let reads = 0;
    // Between the reading of the workspace and the removal, the older file is damaged.
    files.before = (step) => {
      if (step === `read ${path}`) {
        reads += 1;
        if (reads === 2) {
          files.put(path, new TextEncoder().encode('no journal\n'));
        }
      }
    };

    expect(await store.clean()).toStrictEqual({ removed: [B], failed: [] });

    expect(reads).toBe(2);
    expect(inFolder(files, A)).toEqual(['journal.jsonl', 'ready']);
  });

  it('tells a file it could not empty, goes on with the others, and finishes it the next time', async () => {
    const files = new MemoryFiles(ROOT);
    const one = await saved(files, A);
    const two = await saved(files, B);
    const { store } = memory([C, D], files);
    await store.delete(one);
    await store.delete(two);
    let fail = true;
    files.before = (step) => {
      if (fail && step === `remove ${HOME}/journals/${A}/journal.jsonl`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    expect(await store.clean()).toStrictEqual({ removed: [B], failed: [A] });
    expect(inFolder(files, A)).toEqual(['journal.jsonl', 'ready']);
    expect(await listed(store)).toEqual([]);

    fail = false;
    expect(await store.clean()).toStrictEqual({ removed: [A], failed: [] });
    expect(inFolder(files, A)).toEqual([]);
  });

  it('finishes a folder whose journal was removed and whose marker was not', async () => {
    const files = new MemoryFiles(ROOT);
    const first = await saved(files, A);
    const copy = await copied(files, first, B);
    const { store } = memory([C], files);
    await store.delete(copy);
    let fail = true;
    files.before = (step) => {
      if (fail && step === `remove ${HOME}/journals/${A}/ready`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    expect(await store.clean()).toStrictEqual({ removed: [B], failed: [A] });
    expect(inFolder(files, A)).toEqual(['ready']);

    fail = false;
    expect(await store.clean()).toStrictEqual({ removed: [A], failed: [] });
    expect(inFolder(files, A)).toEqual([]);
    expect(await listed(store)).toEqual([]);
  });

  it('passes over a file that another process removed in the same moment', async () => {
    const files = new MemoryFiles(ROOT);
    const chosen = await saved(files, A);
    const { store } = memory([B], files);
    await store.delete(chosen);
    files.before = (step) => {
      if (step === `remove ${HOME}/journals/${A}/journal.jsonl`) {
        files.entries.delete(`${HOME}/journals/${A}/journal.jsonl`);
        files.entries.delete(`${HOME}/journals/${A}/ready`);
      }
    };

    expect(await store.clean()).toStrictEqual({ removed: [A], failed: [] });
  });

  it('removes nothing where nothing is deleted, and nothing where nothing was saved', async () => {
    expect(await memory([]).store.clean()).toStrictEqual({ removed: [], failed: [] });

    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    await saved(files, B, false);
    const { store } = memory([E], files);
    const empty = await store.create();
    await empty.journal.close();
    const before = files.paths();

    expect(await store.clean()).toStrictEqual({ removed: [], failed: [] });
    expect(files.paths()).toEqual(before);
    expect(files.log.filter((step) => step.startsWith('remove'))).toEqual([]);
  });

  it('never removes a folder, and removes a link as a link', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/folder`);
    files.put(`${ROOT}/file`, new Uint8Array());
    files.entries.set(`${ROOT}/link`, { kind: 'link' });

    await expect(files.remove(`${ROOT}/folder`)).rejects.toSatisfy((error) =>
      hasCode(error, 'EPERM'),
    );
    await files.remove(`${ROOT}/link`);
    await files.remove(`${ROOT}/file`);
    await expect(files.remove(`${ROOT}/file`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOENT'),
    );
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/folder/`]);
  });
});

describe('removing on a real disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('removes the journal and the marker of a deleted chat and keeps its folder', async () => {
    const root = (await mkdtemp(join(tmpdir(), 'icode-store-'))).replaceAll('\\', '/');
    folders.push(root);
    const store = new Store({ files: diskFiles, root, workspace: WORKSPACE });
    const { ref, journal } = await store.create();
    await turn(journal, 0);
    await journal.append('sealed', {});
    await journal.close();
    await store.delete(ref);

    expect(await store.clean()).toStrictEqual({ removed: [ref.id], failed: [] });

    expect(await readdir(`${root}/1/${WORKSPACE}/journals/${ref.id}`)).toEqual([]);
    expect(await store.list()).toEqual([]);
    // A folder is not removed by the operation that removes a file.
    await expect(diskFiles.remove(`${root}/1/${WORKSPACE}/journals/${ref.id}`)).rejects.toThrow();
    await expect(diskFiles.remove(`${root}/nothing`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOENT'),
    );
  });
});
