import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Journal } from './journal.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreDamaged, StoreRefusal, StoreRemoved } from './store.js';
import { diskFiles, hasCode } from './storeFiles.js';
import { MemoryFiles } from './testing/memoryFiles.js';

const ROOT = '/store';
const WORKSPACE = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const id = (letter: string): string => letter.repeat(32);
const A = id('a');
const B = id('b');
const C = id('c');

const REQUEST = { adapter: 'scripted', builder: 1 };

function memory(ids: readonly string[], files = new MemoryFiles(ROOT), workspace = WORKSPACE) {
  const left = [...ids];
  const store = new Store({
    files,
    root: ROOT,
    workspace,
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
async function saved(files: MemoryFiles, name: string, workspace = WORKSPACE): Promise<ChatRef> {
  const { ref, journal } = await memory([name], files, workspace).store.create();
  await turn(journal, 0);
  await journal.close();
  return ref;
}

const listed = async (store: Store) => (await store.list()).map((row) => row.id);

describe('removing all saved chats', () => {
  it('makes the next generation, forces the root, and then removes the lower one', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    files.log.length = 0;

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [] });

    const made = files.log.indexOf(`makeFolder ${ROOT}/2`);
    const forced = files.log.indexOf(`forceFolder ${ROOT}`);
    const first = files.log.findIndex((step) => step.startsWith('remove'));
    expect(made).toBeGreaterThan(-1);
    expect(forced).toBeGreaterThan(made);
    expect(first).toBeGreaterThan(forced);
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
    expect(await store.generation()).toBe(2);
    expect(await store.list()).toEqual([]);
  });

  it('removes the chats of every workspace, and the deletions with them', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    await saved(files, B, OTHER);
    const { store } = memory([C], files);
    await store.delete(mine);

    await store.removeAll();

    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
    expect(await listed(memory([], files, OTHER).store)).toEqual([]);
  });

  it('answers a name that was given out before as removed', async () => {
    const files = new MemoryFiles(ROOT);
    const old = await saved(files, A);
    const { store } = memory([A, B], files);

    await store.removeAll();

    expect(await store.session(old)).toStrictEqual({ why: 'removed' });
    expect(await store.continue(old)).toStrictEqual({ why: 'removed' });
    expect(await store.delete(old)).toStrictEqual({ why: 'removed' });
    // A new chat is of the new generation, also with an id that was in use before.
    const again = await store.create();
    expect(again.ref).toStrictEqual({ ...old, generation: 2 });
    await again.journal.close();
  });

  it('counts for every reader from the moment the new folder is there', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    const other = memory([], files).store;
    let seen: string[] | undefined;
    files.before = async (step) => {
      if (seen === undefined && step === `forceFolder ${ROOT}`) {
        seen = [];
        seen = await listed(other);
      }
    };

    await store.removeAll();

    expect(seen).toEqual([]);
  });

  it('goes on when another window made the next generation at the same moment', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    files.before = (step) => {
      if (step === `makeFolder ${ROOT}/2`) {
        files.entries.set(`${ROOT}/2`, { kind: 'folder' });
      }
    };

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [] });
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
  });

  it('makes the second generation where nothing was saved yet, so that a chat started just then is removed too', async () => {
    const { files, store } = memory([A]);
    const other = memory([A], files).store;
    files.before = async (step) => {
      // Another window, which found nothing saved, starts the first chat.
      if (step === `makeFolder ${ROOT}/2` && !files.entries.has(`${ROOT}/1`)) {
        files.entries.set(`${ROOT}/1`, { kind: 'folder' });
        files.entries.set(`${ROOT}/1/${WORKSPACE}`, { kind: 'folder' });
      }
      await Promise.resolve();
    };

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [] });

    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
    expect(await other.generation()).toBe(2);
  });

  it('tells a chat that is started while all are removed as removed', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([B], files);
    const other = memory([], files).store;
    let played = false;
    files.before = async (step) => {
      if (!played && step === `openNew ${ROOT}/1/${WORKSPACE}/journals/${B}/journal.jsonl`) {
        played = true;
        await other.removeAll();
      }
    };

    await expect(store.create()).rejects.toThrow(StoreRemoved);
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
  });

  it('names a generation it could not remove whole, holds regardless, and removes it the next time', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    await saved(files, B);
    const { store } = memory([], files);
    const held = `${ROOT}/1/${WORKSPACE}/journals/${A}/journal.jsonl`;
    let fail = true;
    files.before = (step) => {
      if (fail && step === `remove ${held}`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [1] });
    expect(files.paths()).toContain(held);
    expect(await store.list()).toEqual([]);
    expect(await store.generation()).toBe(2);

    fail = false;
    expect(await store.sweep()).toEqual([]);
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
  });

  it('never takes an older generation for the present one when a higher one is swept while it looks', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    const held = `${ROOT}/1/${WORKSPACE}/journals/${A}/journal.jsonl`;
    let reading = false;
    let played = false;
    files.before = async (step) => {
      // Something of the first generation cannot be removed, so it is left.
      if (step === `remove ${held}`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      // A reader has listed 1 and 2. Before it asks what 2 is, all chats
      // are removed once more: 3 is made and 2 is swept.
      if (reading && !played && step === `kind ${ROOT}/2`) {
        played = true;
        expect(await memory([], files).store.removeAll()).toStrictEqual({
          generation: 3,
          left: [1],
        });
      }
    };
    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [1] });

    reading = true;
    const rows = await memory([], files).store.list();

    expect(played).toBe(true);
    expect(rows).toEqual([]);
    expect(await store.generation()).toBe(3);
  });

  it('gives up when the generations change every time they are looked for', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/1`);
    const { store } = memory([], files);
    let next = 2;
    // A folder with the name of a generation is there when the root is
    // listed and gone when it is asked what it is, every time.
    files.before = (step) => {
      if (step === `list ${ROOT}`) {
        files.entries.set(`${ROOT}/${String(next)}`, { kind: 'folder' });
      }
      if (step === `kind ${ROOT}/${String(next)}`) {
        files.entries.delete(`${ROOT}/${String(next)}`);
        next += 1;
      }
    };

    await expect(store.generation()).rejects.toThrow('change every time');
    expect(next).toBe(18);
  });

  it('removes every lower generation it finds, and never the present one', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/1`, `${ROOT}/3`, `${ROOT}/7`, `${ROOT}/7/kept`);
    files.put(`${ROOT}/3/left-over`, new Uint8Array());
    files.put(`${ROOT}/notes.txt`, new Uint8Array());
    const { store } = memory([], files);

    expect(await store.sweep()).toEqual([]);

    expect(files.paths()).toEqual([
      `${ROOT}/`,
      `${ROOT}/7/`,
      `${ROOT}/7/kept/`,
      `${ROOT}/notes.txt`,
    ]);
    // With one generation, or none, there is nothing below.
    expect(await store.sweep()).toEqual([]);
    expect(await memory([]).store.sweep()).toEqual([]);
  });

  it('removes a link as a link, and nothing behind it', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/1`, `${ROOT}/2`, '/elsewhere');
    files.put('/elsewhere/precious', new Uint8Array());
    files.entries.set(`${ROOT}/1/link`, { kind: 'link' });
    const { store } = memory([], files);

    expect(await store.sweep()).toEqual([]);

    expect(files.log).not.toContain('list /elsewhere');
    expect(files.paths()).toEqual(['/elsewhere/', '/elsewhere/precious', `${ROOT}/`, `${ROOT}/2/`]);
  });

  it('passes over what another process removes in the same moment', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    files.before = (step) => {
      if (step === `list ${ROOT}/1/${WORKSPACE}/journals`) {
        files.removeTree(`${ROOT}/1/${WORKSPACE}`);
      }
    };

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [] });
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/2/`]);
  });

  it('passes over a file that another process removes just before', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    const marker = `${ROOT}/1/${WORKSPACE}/journals/${A}/ready`;
    files.before = (step) => {
      if (step === `remove ${marker}`) {
        files.entries.delete(marker);
      }
    };

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [] });
    expect(files.log).toContain(`remove ${marker}`);
  });

  it('names a generation in which another process makes a file while it is removed', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    let played = false;
    files.before = (step) => {
      if (!played && step === `removeFolder ${ROOT}/1/${WORKSPACE}`) {
        played = true;
        files.put(`${ROOT}/1/${WORKSPACE}/late`, new Uint8Array());
      }
    };

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [1] });
    expect(await store.sweep()).toEqual([]);
  });

  it('is refused at the highest number a generation can have', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/${String(Number.MAX_SAFE_INTEGER)}`);
    const { store } = memory([], files);
    const before = files.paths();

    await expect(store.removeAll()).rejects.toThrow(StoreRefusal);
    expect(files.paths()).toEqual(before);
  });

  it('does not take a file or a link with the name of the next generation for it', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/1`);
    files.entries.set(`${ROOT}/2`, { kind: 'link' });
    const { store } = memory([], files);

    await expect(store.removeAll()).rejects.toThrow(StoreDamaged);
    expect(files.paths()).toContain(`${ROOT}/1/`);
  });

  it('fails, and removes nothing, when the root cannot be forced', async () => {
    const files = new MemoryFiles(ROOT);
    await saved(files, A);
    const { store } = memory([], files);
    files.before = (step) => {
      if (step === `forceFolder ${ROOT}`) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
    };

    await expect(store.removeAll()).rejects.toThrow('EIO');
    expect(files.log.filter((step) => step.startsWith('remove'))).toEqual([]);
  });

  it('removes only an empty folder with the operation that removes a folder', async () => {
    const files = new MemoryFiles(ROOT, `${ROOT}/full`, `${ROOT}/empty`);
    files.put(`${ROOT}/full/file`, new Uint8Array());

    await expect(files.removeFolder(`${ROOT}/full`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOTEMPTY'),
    );
    await expect(files.removeFolder(`${ROOT}/full/file`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOTDIR'),
    );
    await expect(files.removeFolder(`${ROOT}/nothing`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOENT'),
    );
    await files.removeFolder(`${ROOT}/empty`);
    expect(files.paths()).toEqual([`${ROOT}/`, `${ROOT}/full/`, `${ROOT}/full/file`]);
  });
});

describe('removing all saved chats on a real disk', () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) {
      await rm(folder, { recursive: true, force: true });
    }
  });
  async function temporary(): Promise<string> {
    const made = (await mkdtemp(join(tmpdir(), 'icode-store-'))).replaceAll('\\', '/');
    folders.push(made);
    return made;
  }

  it('removes the lower generation with all that is in it, and leaves what a link leads to', async (context) => {
    const root = await temporary();
    const outside = await temporary();
    await writeFile(`${outside}/precious`, 'kept');
    const store = new Store({ files: diskFiles, root, workspace: WORKSPACE });
    const { ref, journal } = await store.create();
    await turn(journal, 0);
    await journal.close();
    await store.delete(ref);
    await mkdir(`${root}/1/something-else`);
    await writeFile(`${root}/1/something-else/file`, 'x');
    try {
      // A junction on Windows, where it needs no special right; a link elsewhere.
      await symlink(outside, `${root}/1/link`, 'junction');
    } catch (error) {
      if (hasCode(error, 'EPERM')) {
        context.skip();
      }
      throw error;
    }

    expect(await store.removeAll()).toStrictEqual({ generation: 2, left: [] });

    expect(await readdir(root)).toEqual(['2']);
    expect(await readdir(outside)).toEqual(['precious']);
    expect(await store.list()).toEqual([]);
    expect(await store.session(ref)).toStrictEqual({ why: 'removed' });
  });

  it('removes only an empty folder with the operation that removes a folder', async () => {
    const root = await temporary();
    await mkdir(`${root}/full`);
    await writeFile(`${root}/full/file`, 'x');

    await expect(diskFiles.removeFolder(`${root}/full`)).rejects.toThrow();
    await expect(diskFiles.removeFolder(`${root}/nothing`)).rejects.toSatisfy((error) =>
      hasCode(error, 'ENOENT'),
    );
    expect(await readdir(`${root}/full`)).toEqual(['file']);
  });
});
