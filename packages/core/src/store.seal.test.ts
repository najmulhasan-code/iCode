import { describe, expect, it } from 'vitest';
import { type Journal, JournalStopped, readJournal } from './journal.js';
import { readSession, turnEndBody, turnStartBody } from './sessionRecords.js';
import { type ChatRef, Store, StoreRefusal, sealJournal } from './store.js';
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
    text: 'answer',
    parts: [{ kind: 'text', text: 'answer' }],
  });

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
  await journal.append('turn-start', start(number));
  await journal.append('turn-end', reply(number));
}

const path = (name: string) => `${HOME}/journals/${name}/journal.jsonl`;
const read = (files: MemoryFiles, name: string) =>
  readJournal(files.bytes(path(name)) ?? new Uint8Array());
const kinds = (files: MemoryFiles, name: string) =>
  read(files, name).records.map((record) => record.t);

describe('sealing a journal', () => {
  it('writes the line that seals the file and closes it', async () => {
    const { files, store } = memory([A]);
    const { journal } = await store.create();
    await turn(journal, 0);

    await sealJournal(journal);

    expect(kinds(files, A)).toEqual(['header', 'turn-start', 'turn-end', 'sealed']);
    expect(files.log.at(-1)).toBe(`close ${path(A)}`);
    expect((await store.list()).map((row) => row.kind === 'chat' && row.end)).toEqual(['sealed']);
    await expect(journal.append('note', {})).rejects.toThrow(JournalStopped);
  });

  it('ends a turn that is still open as interrupted, before the seal', async () => {
    const { files, store } = memory([A]);
    const { ref, journal } = await store.create();
    await turn(journal, 0);
    await journal.append('turn-start', start(1));

    await sealJournal(journal);

    expect(kinds(files, A).slice(-2)).toEqual(['turn-end', 'sealed']);
    expect(read(files, A).records.at(-2)?.body).toStrictEqual({
      turn: 1,
      outcome: 'interrupted',
      why: 'core-stopped',
    });
    const session = readSession(read(files, A).records);
    expect(typeof session).toBe('object');
    expect(await store.session(ref)).toMatchObject({ file: A });
  });

  it('only closes a journal that is final already', async () => {
    const { files, store } = memory([A, B]);
    const sealed = await store.create();
    await turn(sealed.journal, 0);
    await sealed.journal.append('sealed', {});
    const stopped = await store.create();
    await turn(stopped.journal, 0);
    await stopped.journal.append('stopped', { why: 'setting' });

    await sealJournal(sealed.journal);
    await sealJournal(stopped.journal);

    expect(kinds(files, A).at(-1)).toBe('sealed');
    expect(kinds(files, A).filter((kind) => kind === 'sealed')).toHaveLength(1);
    expect(kinds(files, B).at(-1)).toBe('stopped');
    expect(files.log.filter((step) => step.startsWith('close'))).toEqual([
      `close ${path(A)}`,
      `close ${path(B)}`,
    ]);
  });

  it('closes the file and tells the failure when the seal cannot be written', async () => {
    const { files, store } = memory([A]);
    const { journal } = await store.create();
    await turn(journal, 0);
    files.before = (step) => {
      if (step === `write ${path(A)}`) {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
    };

    await expect(sealJournal(journal)).rejects.toThrow(JournalStopped);

    expect(files.log.at(-1)).toBe(`close ${path(A)}`);
    expect(kinds(files, A)).toEqual(['header', 'turn-start', 'turn-end']);
  });

  it('lets another process remove the file once its chat is deleted', async () => {
    const { files, store } = memory([A, B]);
    const { ref, journal } = await store.create();
    await turn(journal, 0);
    await sealJournal(journal);
    const other = memory([C], files).store;

    await other.delete(ref);

    expect(await other.clean()).toStrictEqual({ removed: [A], failed: [] });
  });
});

describe('asking whether a chat is still there', () => {
  async function saved(files: MemoryFiles, name: string): Promise<ChatRef> {
    const { ref, journal } = await memory([name], files).store.create();
    await turn(journal, 0);
    await journal.close();
    return ref;
  }

  it('says so for a chat that is there, and reads no journal for it', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    await saved(files, B);
    const { store } = memory([], files);
    files.log.length = 0;

    expect(await store.stillThere(mine)).toStrictEqual({ there: true });

    expect(files.log.filter((step) => step.includes('/journals'))).toEqual([]);
  });

  it('says deleted once a deletion names its file, also when its contents are removed', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    const other = await saved(files, B);
    const { store } = memory([C], files);

    await store.delete(mine);

    expect(await store.stillThere(mine)).toStrictEqual({ why: 'deleted' });
    expect(await store.stillThere(other)).toStrictEqual({ there: true });
    await store.clean([mine]);
    expect(await store.stillThere(mine)).toStrictEqual({ why: 'deleted' });
  });

  it('is not touched by a deletion of the chat it was continued from', async () => {
    const files = new MemoryFiles(ROOT);
    // The source goes on in its own window after it was copied.
    const first = await memory([A], files).store.create();
    await turn(first.journal, 0);
    const { store } = memory([B, C, D], files);
    const copy = await store.continue(first.ref);
    if ('why' in copy) {
      throw new Error(copy.why);
    }
    await turn(copy.journal, 1);
    await turn(first.journal, 1);
    await first.journal.close();
    expect((await store.list()).map((row) => row.id)).toEqual([A, B]);

    expect(await store.delete(first.ref)).toStrictEqual({ deleted: true });

    expect(await store.stillThere(copy.ref)).toStrictEqual({ there: true });
    expect(await store.stillThere(first.ref)).toStrictEqual({ why: 'deleted' });
    await copy.journal.close();
  });

  it('says removed once all saved chats were removed, and for a name of another generation', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    const { store } = memory([], files);

    expect(await store.stillThere({ ...mine, generation: 2 })).toStrictEqual({ why: 'removed' });
    await store.removeAll();
    expect(await store.stillThere(mine)).toStrictEqual({ why: 'removed' });
    expect(await memory([]).store.stillThere(mine)).toStrictEqual({ why: 'removed' });
  });

  it('never says a deleted chat is there when all chats are removed while it reads the deletions', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    const { store } = memory([B], files);
    await store.delete(mine);
    expect(await store.stillThere(mine)).toStrictEqual({ why: 'deleted' });
    let played = false;
    // The generation was found to be the present one. Before the folder of
    // the deletions is asked for, all chats are removed and it is swept.
    files.before = async (step) => {
      if (!played && step === `kind ${HOME}/deleted`) {
        played = true;
        expect(await memory([], files).store.removeAll()).toStrictEqual({
          generation: 2,
          left: [],
        });
      }
    };

    expect(await store.stillThere(mine)).toStrictEqual({ why: 'removed' });
    expect(played).toBe(true);
  });

  it('tells a failure of the last look as a failure, and not as a chat that is there', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    const { store } = memory([], files);
    let lists = 0;
    files.before = (step) => {
      if (step === `list ${ROOT}`) {
        lists += 1;
        if (lists === 2) {
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
      }
    };

    await expect(store.stillThere(mine)).rejects.toThrow('EIO');
  });

  it('does not take a deletion without a marker, or one whose record is not whole', async () => {
    const files = new MemoryFiles(ROOT);
    const mine = await saved(files, A);
    const { store } = memory([], files);
    const record = new TextEncoder().encode(JSON.stringify({ format: 1, file: A, lineage: [] }));
    files.entries.set(`${HOME}/deleted/${B}`, { kind: 'folder' });
    files.put(`${HOME}/deleted/${B}/record.json`, record);
    files.entries.set(`${HOME}/deleted/${C}`, { kind: 'folder' });
    files.put(`${HOME}/deleted/${C}/record.json`, record.slice(0, 20));
    files.put(`${HOME}/deleted/${C}/ready`, new Uint8Array());

    expect(await store.stillThere(mine)).toStrictEqual({ there: true });

    files.put(`${HOME}/deleted/${B}/ready`, new Uint8Array());
    expect(await store.stillThere(mine)).toStrictEqual({ why: 'deleted' });
  });

  it('refuses a name of another workspace, or one that is no name of a chat', async () => {
    const { store } = memory([]);

    await expect(
      store.stillThere({ generation: 1, workspace: 'b'.repeat(64), id: A }),
    ).rejects.toThrow(StoreRefusal);
    await expect(
      store.stillThere({ generation: 1, workspace: WORKSPACE, id: 'x' }),
    ).rejects.toThrow(StoreRefusal);
  });
});
