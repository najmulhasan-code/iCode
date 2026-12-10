import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CHATS_FILE, CHATS_FOLDER, MIN_SQLITE, type SqliteModule } from './chatDb.js';
import { textMessage } from './model.js';
import { pendingBody, stepBody, turnEndBody, turnStartBody } from './sessionRecords.js';
import {
  CHAT_STORE_LIMITS,
  ChatStore,
  type WorkerLike,
  type WorkerMessage,
  type WorkerRequest,
} from './chatStore.js';
import { StorageRefused } from './storage.js';

/** A worker that answers only when the test says so. */
class FakeWorker extends EventEmitter implements WorkerLike {
  readonly asked: WorkerRequest[] = [];
  postMessage(message: WorkerRequest): void {
    this.asked.push(message);
  }
  post(message: WorkerMessage): void {
    this.emit('message', message);
  }
  stop(): void {
    this.emit('exit', 1);
  }
  terminate(): Promise<number> {
    this.stop();
    return Promise.resolve(1);
  }
}

/** A store on fake workers: the first opens at once, as do later ones. */
async function fakeStore(): Promise<{ store: ChatStore; workers: FakeWorker[] }> {
  const workers: FakeWorker[] = [];
  const store = await ChatStore.open({
    root: '/unused',
    start: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      queueMicrotask(() => {
        worker.post({ open: 'f'.repeat(32) });
      });
      return worker;
    },
  });
  return { store, workers };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the store of saved chats, on its worker', () => {
  it('answers an operation with what the worker gave', async () => {
    const { store, workers } = await fakeStore();
    const answer = store.size();
    await settle();
    expect(workers[0]?.asked).toEqual([{ id: 0, op: 'size', args: null }]);
    workers[0]?.post({ id: 0, outcome: 'done', value: { bytes: 4096 } });

    expect(await answer).toEqual({ outcome: 'done', value: { bytes: 4096 } });
  });

  it('refuses an operation for which there is no room, without sending it', async () => {
    const { store, workers } = await fakeStore();
    for (let at = 0; at < CHAT_STORE_LIMITS.maxWaiting; at += 1) {
      void store.size();
    }
    await settle();

    expect(await store.size()).toEqual({ outcome: 'busy' });
    expect(workers[0]?.asked).toHaveLength(CHAT_STORE_LIMITS.maxWaiting);
  });

  it('counts calls made together, before any is sent', async () => {
    const { store, workers } = await fakeStore();
    const answers = Array.from({ length: CHAT_STORE_LIMITS.maxWaiting + 1 }, () => store.size());

    expect(await answers[CHAT_STORE_LIMITS.maxWaiting]).toEqual({ outcome: 'busy' });
    await settle();
    expect(workers[0]?.asked).toHaveLength(CHAT_STORE_LIMITS.maxWaiting);
  });

  it('sends what was asked before closing, and only then closes', async () => {
    const { store, workers } = await fakeStore();
    const answer = store.size();
    const closing = store.close();
    await settle();

    expect(workers[0]?.asked).toEqual([
      { id: 0, op: 'size', args: null },
      { close: true, checkpoint: true },
    ]);
    workers[0]?.post({ id: 0, outcome: 'done', value: { bytes: 1 } });
    workers[0]?.stop();
    expect(await answer).toEqual({ outcome: 'done', value: { bytes: 1 } });
    await closing;
  });

  it('keeps room for an operation that ends something', async () => {
    const { store, workers } = await fakeStore();
    for (let at = 0; at < CHAT_STORE_LIMITS.maxWaiting; at += 1) {
      void store.size();
    }
    void store.checkpoint();
    await settle();

    expect(workers[0]?.asked).toHaveLength(CHAT_STORE_LIMITS.maxWaiting + 1);
  });

  it('answers unknown for what a worker that stopped was given, and starts another', async () => {
    const { store, workers } = await fakeStore();
    const lost = store.size();
    await settle();
    workers[0]?.stop();
    expect(await lost).toEqual({ outcome: 'unknown' });

    const next = store.size();
    await settle();
    await settle();
    expect(workers).toHaveLength(2);
    workers[1]?.post({ id: 1, outcome: 'done', value: { bytes: 1 } });
    expect(await next).toEqual({ outcome: 'done', value: { bytes: 1 } });
  });

  it('tells why the database could not be opened', async () => {
    const opening = ChatStore.open({
      root: '/unused',
      start: () => {
        const worker = new FakeWorker();
        queueMicrotask(() => {
          worker.post({ refused: 'store-not-ours' });
        });
        return worker;
      },
    });

    await expect(opening).rejects.toThrow(StorageRefused);
    await expect(opening).rejects.toMatchObject({ why: 'store-not-ours' });
  });

  it('closes without copying the log into the database when asked, as a store that only tidies does', async () => {
    const { store, workers } = await fakeStore();
    const closing = store.close({ checkpoint: false });
    await settle();
    expect(workers[0]?.asked).toEqual([{ close: true, checkpoint: false }]);
    workers[0]?.stop();
    await closing;
  });

  it('does nothing once closed', async () => {
    const { store, workers } = await fakeStore();
    const closing = store.close();
    await settle();
    expect(workers[0]?.asked).toEqual([{ close: true, checkpoint: true }]);
    workers[0]?.stop();
    await closing;

    expect(await store.size()).toEqual({ outcome: 'closed' });
  });
});

/** Whether this runtime has the SQLite the store needs. The runtime VS Code ships has. */
const supported = await import('node:sqlite').then(
  (module) => {
    const probe = new (module as SqliteModule).DatabaseSync(':memory:');
    const found = String(probe.prepare('select sqlite_version() as v').get()?.v).split('.');
    probe.close();
    const sign = MIN_SQLITE.map((least, at) => Math.sign(Number(found[at] ?? 0) - least)).find(
      (one) => one !== 0,
    );
    return sign !== -1;
  },
  () => false,
);

describe.skipIf(!supported)('the store of saved chats, on a real worker', () => {
  // The worker runs the built file: the test script builds first.
  const workerFile = fileURLToPath(new URL('../dist/chatWorker.js', import.meta.url));
  const roots: string[] = [];
  afterAll(async () => {
    for (const root of roots) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const newRoot = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), 'icode-chatstore-'));
    roots.push(root);
    return root;
  };

  it('opens the database, answers, and leaves no log behind when closed', async () => {
    const root = await newRoot();
    const store = await ChatStore.open({ root, workerFile });
    const size = await store.size();
    expect(size.outcome).toBe('done');
    expect(await store.checkpoint()).toEqual({ outcome: 'done', value: { done: true } });
    await store.close();

    const log = await stat(join(root, CHATS_FOLDER, `${CHATS_FILE}-wal`)).catch(() => undefined);
    expect(log?.size ?? 0).toBe(0);
  });

  it('gives two workers that open a new database at once the same one', async () => {
    const root = await newRoot();
    // One of them may find the other making it and be told to come back:
    // busy is a right answer, two databases never are.
    const opening = async (): Promise<ChatStore> => {
      for (let tries = 0; ; tries += 1) {
        try {
          return await ChatStore.open({ root, workerFile });
        } catch (error) {
          expect(error).toMatchObject({ why: 'store-busy' });
          if (tries === 20) {
            throw error;
          }
        }
      }
    };
    const [one, two] = await Promise.all([opening(), opening()]);

    expect(one.databaseId).toBe(two.databaseId);
    await Promise.all([one.close(), two.close()]);
  });
});

describe.skipIf(!supported)('a chat and its records, on a real worker', () => {
  const workerFile = fileURLToPath(new URL('../dist/chatWorker.js', import.meta.url));
  const WORKSPACE = 'a'.repeat(64);
  const REQUEST = { adapter: 'anthropic', builder: 1, model: 'some-model' };
  const roots: string[] = [];
  const stores: ChatStore[] = [];
  afterAll(async () => {
    for (const store of stores) {
      await store.close();
    }
    for (const root of roots) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const open = async (maxDbBytes?: number) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-chatrecords-'));
    roots.push(root);
    const store = await ChatStore.open({
      root,
      workerFile,
      ...(maxDbBytes === undefined ? {} : { maxDbBytes }),
    });
    stores.push(store);
    return { root, store };
  };
  const done = <T>(answer: { outcome: string; value?: T }): T => {
    if (answer.outcome !== 'done' || answer.value === undefined) {
      throw new Error(`expected done, got ${answer.outcome}`);
    }
    return answer.value;
  };
  const start = turnStartBody({ turn: 0, user: 'hello', request: REQUEST, at: 1 });
  const end = turnEndBody({ turn: 0, outcome: 'reply', stopReason: 'end', text: 'hi', at: 2 });

  it('makes a chat with its header, and reads it back the same', async () => {
    const { store } = await open();
    const made = done(await store.createChat(WORKSPACE));
    const read = done(await store.readChat(made.identity.chat));

    expect(read.identity).toEqual(made.identity);
    expect(read.identity.count).toBe(1);
    expect(read.reading.file).toBe(made.identity.chat);
  });

  it('stores a turn, and a read gives back the same session', async () => {
    const { store } = await open();
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));
    expect(chat.token).toMatch(/^[0-9a-f]{32}$/);
    chat = done(await store.appendNote(chat, { key: 'a', value: 'one' }));
    chat = done(await store.finishTurn(chat, end));
    const read = done(await store.readChat(chat.identity.chat));

    expect(chat.token).toBeNull();
    expect(read.identity).toEqual(chat.identity);
    expect(read.records).toEqual(chat.records);
    expect(read.reading.display.map(({ kind }) => kind)).toEqual(['user', 'reply']);
  });

  it('refuses a record the chat may not have next, and stores nothing', async () => {
    const { store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    const wrong = turnStartBody({ turn: 5, user: 'hello', request: REQUEST });

    expect(await store.reserveTurn(chat, wrong)).toEqual({ outcome: 'invalid' });
    expect(done(await store.readChat(chat.identity.chat)).identity.count).toBe(1);
  });

  it('lets one of two starts from the same state through', async () => {
    const { store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    done(await store.reserveTurn(chat, start));

    expect(await store.reserveTurn(chat, start)).toEqual({ outcome: 'conflict' });
  });

  it('writes a turn only with its token, and a takeover fences the one that held it', async () => {
    const { store } = await open();
    const created = done(await store.createChat(WORKSPACE));
    const mine = done(await store.reserveTurn(created, start));
    // Another window reads the chat and sees the open turn.
    const seen = done(await store.readChat(created.identity.chat));
    expect(seen.token).toBeNull();
    expect(seen.seen).toBe(mine.seen);
    // A reader may not end or add to a turn it does not hold, nor start another.
    expect(await store.finishTurn(seen, end)).toEqual({ outcome: 'conflict' });
    expect(await store.appendNote(seen, { key: 'a', value: 'x' })).toEqual({ outcome: 'conflict' });
    expect(await store.reserveTurn(seen, start)).toEqual({ outcome: 'conflict' });
    const stopped = turnEndBody({ turn: 0, outcome: 'interrupted', why: 'core-stopped' });
    const next = turnStartBody({ turn: 1, user: 'again', request: REQUEST });
    const taken = done(await store.takeOver(seen, stopped, next));

    expect(taken.token).not.toBe(mine.token);
    expect(await store.finishTurn(mine, end)).toEqual({ outcome: 'conflict' });
    expect(await store.takeOver(seen, stopped, next)).toEqual({ outcome: 'conflict' });
  });

  it('stores the steps of a turn with the notes they set, and reads them back', async () => {
    const { store } = await open();
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));
    const said = textMessage('assistant', 'hi');
    chat = done(
      await store.appendStep(chat, stepBody({ turn: 0, index: 0, message: said }), [
        { key: 'a', value: 'one' },
      ]),
    );
    const kept = turnEndBody({ turn: 0, outcome: 'reply', stopReason: 'end', text: '', kept: 1 });
    chat = done(await store.finishTurn(chat, kept));
    const read = done(await store.readChat(chat.identity.chat));

    expect(read.records.map(({ t }) => t)).toEqual([
      'header',
      'turn-start',
      'step',
      'note',
      'turn-end',
    ]);
    expect(read.reading.messages).toEqual([textMessage('user', 'hello'), said]);
  });

  it('adds a note to tell between turns, and never while a turn is open', async () => {
    const { store } = await open();
    const note = pendingBody('The files hold again what they held before.');
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));

    expect(await store.writeBetween(chat, [['pending', note]])).toEqual({ outcome: 'conflict' });
    chat = done(await store.finishTurn(chat, end));
    expect(await store.writeBetween(chat, [['turn-start', start]])).toEqual({ outcome: 'invalid' });
    chat = done(await store.writeBetween(chat, [['pending', note]]));
    const read = done(await store.readChat(chat.identity.chat));

    expect(chat.token).toBeNull();
    expect(read.reading.pending).toEqual(['The files hold again what they held before.']);
  });

  it('takes nothing more once saving stopped with the end of a turn', async () => {
    const { store } = await open();
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));
    chat = done(await store.finishTurn(chat, end, ChatStore.newOperation(), { why: 'full' }));
    const next = turnStartBody({ turn: 1, user: 'again', request: REQUEST });

    expect(await store.reserveTurn(chat, next)).toEqual({ outcome: 'invalid' });
    expect(await store.writeBetween(chat, [['pending', pendingBody('x')]])).toEqual({
      outcome: 'invalid',
    });
    expect(done(await store.readChat(chat.identity.chat)).records.at(-1)?.t).toBe('stopped');
  });

  it('keeps a chat small enough to be read, with room at its end to finish its turn', async () => {
    const { root, store } = await open();
    await store.close();
    const small = await ChatStore.open({ root, workerFile, maxChatBytes: 8192, finishBytes: 2048 });
    stores.push(small);
    let chat = done(await small.createChat(WORKSPACE));
    chat = done(await small.reserveTurn(chat, start));
    let refused: string | undefined;
    for (let at = 0; at < 20 && refused === undefined; at += 1) {
      const added = await small.appendNote(chat, { key: `k${String(at)}`, value: 'x'.repeat(900) });
      if (added.outcome === 'done') {
        chat = added.value;
      } else {
        refused = added.outcome;
      }
    }

    expect(refused).toBe('too-large');
    expect(chat.bytes).toBeLessThanOrEqual(8192 - 2048);
    chat = done(await small.finishTurn(chat, end, ChatStore.newOperation(), { why: 'too-large' }));
    expect(done(await small.readChat(chat.identity.chat)).bytes).toBe(chat.bytes);
  });

  it('says saving stopped between turns when the database is full', async () => {
    const { root, store } = await open();
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));
    chat = done(await store.appendNote(chat, { key: 'a', value: 'x'.repeat(2 * 1024 * 1024) }));
    chat = done(await store.finishTurn(chat, end));
    await store.close();
    const full = await ChatStore.open({ root, workerFile, maxDbBytes: 1024 * 1024 });
    stores.push(full);
    const read = done(await full.readChat(chat.identity.chat));

    expect(await full.writeBetween(read, [['pending', pendingBody('x')]])).toEqual({
      outcome: 'full',
    });
    expect(await full.writeBetween(read, [])).toEqual({ outcome: 'invalid' });
    const stopped = done(await full.writeBetween(read, [['stopped', { why: 'full' }]]));
    expect(stopped.reading.end).toEqual({ kind: 'stopped', why: 'full' });
  });

  it('answers a repeated operation from its receipt, and changes nothing', async () => {
    const { store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    const op = ChatStore.newOperation();
    const first = done(await store.reserveTurn(chat, start, op));
    const again = done(await store.reserveTurn(chat, start, op));

    expect(again.identity).toEqual(first.identity);
    expect(again.token).toBe(first.token);
    expect(done(await store.readChat(chat.identity.chat)).identity.count).toBe(2);
    expect(await store.outcomeOf(op, Date.now())).toEqual({
      outcome: 'done',
      value: { found: true, value: { identity: first.identity, token: first.token } },
    });
    expect(await store.outcomeOf(ChatStore.newOperation(), Date.now())).toEqual({
      outcome: 'done',
      value: { found: false },
    });
    const other = turnStartBody({ turn: 0, user: 'other', request: REQUEST });
    expect(await store.reserveTurn(chat, other, op)).toEqual({ outcome: 'invalid' });
  });

  it('finds a stored byte that was changed', async () => {
    const { root, store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    done(await store.reserveTurn(chat, start));
    const sqlite = (await import('node:sqlite')) as SqliteModule;
    const db = new sqlite.DatabaseSync(join(root, CHATS_FOLDER, CHATS_FILE));
    db.prepare(
      "update record set line = cast(replace(cast(line as text), 'hello', 'hallo') as blob) where seq = 1",
    ).run();
    db.close();

    expect(await store.readChat(chat.identity.chat)).toEqual({ outcome: 'damaged' });
  });

  it('reads a chat whose records do not match its count as damaged', async () => {
    const { root, store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    done(await store.reserveTurn(chat, start));
    const sqlite = (await import('node:sqlite')) as SqliteModule;
    const db = new sqlite.DatabaseSync(join(root, CHATS_FOLDER, CHATS_FILE));
    db.prepare('delete from record where seq = 1').run();
    db.close();

    expect(await store.readChat(chat.identity.chat)).toEqual({ outcome: 'damaged' });
  });

  it('lists the chats of a workspace, the latest first, in pages', async () => {
    const { store } = await open();
    const made: string[] = [];
    for (let at = 1; at <= 5; at += 1) {
      made.push(done(await store.createChat(WORKSPACE, at)).identity.chat);
    }
    done(await store.createChat('c'.repeat(64), 9));
    const first = done(await store.listChats(WORKSPACE, null, 2));
    const second = done(await store.listChats(WORKSPACE, first.next, 2));
    const third = done(await store.listChats(WORKSPACE, second.next, 2));

    expect([...first.entries, ...second.entries, ...third.entries].map(({ chat }) => chat)).toEqual(
      [...made].reverse(),
    );
    expect(third.next).toBeNull();
  });

  it('shows the beginning of what was first written, and how many turns ended', async () => {
    const { store } = await open();
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));
    done(await store.finishTurn(chat, end));
    const [listed] = done(await store.listChats(WORKSPACE)).entries;

    expect(listed).toMatchObject({ chat: chat.identity.chat, first: 'hello', turns: 1, lastAt: 2 });
  });

  it('says which chats have a turn that has not ended', async () => {
    const { store } = await open();
    const ended = done(await store.createChat(WORKSPACE, 1));
    done(await store.finishTurn(done(await store.reserveTurn(ended, start)), end));
    const running = done(await store.createChat(WORKSPACE, 2));
    done(await store.reserveTurn(running, start));
    const listed = done(await store.listChats(WORKSPACE)).entries;

    expect(listed.map((chat) => [chat.chat, chat.open])).toEqual(
      expect.arrayContaining([
        [ended.identity.chat, false],
        [running.identity.chat, true],
      ]),
    );
  });

  it('deletes a chat: it is in no list, is read as deleted, and takes no write', async () => {
    const { store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    const op = ChatStore.newOperation();
    expect(await store.deleteChat(chat.identity, op)).toEqual({
      outcome: 'done',
      value: { deleted: chat.identity.chat },
    });

    expect(done(await store.listChats(WORKSPACE)).entries).toEqual([]);
    expect(await store.readChat(chat.identity.chat)).toEqual({ outcome: 'deleted' });
    expect(await store.reserveTurn(chat, start)).toEqual({ outcome: 'deleted' });
    // Asked again, it is answered from its receipt.
    expect(await store.deleteChat(chat.identity, op)).toEqual({
      outcome: 'done',
      value: { deleted: chat.identity.chat },
    });
  });

  it('deletes a chat that cannot be read, by its entry in the list', async () => {
    const { root, store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    const sqlite = (await import('node:sqlite')) as SqliteModule;
    const db = new sqlite.DatabaseSync(join(root, CHATS_FOLDER, CHATS_FILE));
    db.prepare('delete from record where seq = 0').run();
    db.close();
    expect(await store.readChat(chat.identity.chat)).toEqual({ outcome: 'damaged' });
    const [listed] = done(await store.listChats(WORKSPACE)).entries;
    if (listed === undefined) {
      throw new Error('the chat is listed');
    }

    expect((await store.deleteChat(listed.identity)).outcome).toBe('done');
    expect(done(await store.listChats(WORKSPACE)).entries).toEqual([]);
  });

  it('does not delete a chat that moved since it was read', async () => {
    const { store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    done(await store.reserveTurn(chat, start));

    expect(await store.deleteChat(chat.identity)).toEqual({ outcome: 'conflict' });
  });

  it('removes all chats at once, and new ones come after', async () => {
    const { store } = await open();
    const old = done(await store.createChat(WORKSPACE));
    done(await store.removeAll());
    const fresh = done(await store.createChat(WORKSPACE));

    expect(done(await store.listChats(WORKSPACE)).entries.map(({ chat }) => chat)).toEqual([
      fresh.identity.chat,
    ]);
    expect(await store.readChat(old.identity.chat)).toEqual({ outcome: 'deleted' });
    expect(await store.reserveTurn(old, start)).toEqual({ outcome: 'deleted' });
  });

  it('tells a turn that was taken over that it is no longer its own', async () => {
    const { store } = await open();
    const created = done(await store.createChat(WORKSPACE));
    const mine = done(await store.reserveTurn(created, start));
    expect(await store.presence(mine)).toEqual({ outcome: 'done', value: { held: true } });
    const seen = done(await store.readChat(created.identity.chat));
    const stopped = turnEndBody({ turn: 0, outcome: 'interrupted', why: 'core-stopped' });
    done(
      await store.takeOver(seen, stopped, turnStartBody({ turn: 1, user: 'b', request: REQUEST })),
    );

    expect(await store.presence(mine)).toEqual({ outcome: 'done', value: { held: false } });
  });

  it('makes a chat from another up to the end of a turn, which stays when the source goes', async () => {
    const { store } = await open();
    let source = done(await store.createChat(WORKSPACE));
    source = done(await store.reserveTurn(source, start));
    source = done(await store.finishTurn(source, end));
    const second = turnStartBody({ turn: 1, user: 'more', request: REQUEST });
    source = done(await store.reserveTurn(source, second));
    source = done(
      await store.finishTurn(
        source,
        turnEndBody({ turn: 1, outcome: 'reply', stopReason: 'end', text: 'yes' }),
      ),
    );
    const op = ChatStore.newOperation();
    const copy = done(await store.branchChat(source, 3, 10, op));
    // Asked again, the same copy is given.
    expect(done(await store.branchChat(source, 3, 20, op)).identity).toEqual(copy.identity);

    expect(copy.identity.chat).not.toBe(source.identity.chat);
    expect(copy.records.slice(1)).toEqual(source.records.slice(1, 3));
    expect(copy.reading.display.map(({ kind }) => kind)).toEqual(['user', 'reply']);
    done(await store.deleteChat(source.identity));
    expect(done(await store.readChat(copy.identity.chat)).identity).toEqual(copy.identity);
    expect(done(await store.listChats(WORKSPACE)).entries).toMatchObject([
      { chat: copy.identity.chat, first: 'hello', turns: 1 },
    ]);
  });

  it('makes no copy from a point that does not end a turn, or from a source that moved', async () => {
    const { store } = await open();
    let source = done(await store.createChat(WORKSPACE));
    const read = source;
    source = done(await store.reserveTurn(source, start));
    expect(await store.branchChat(source, 2)).toEqual({ outcome: 'invalid' });
    source = done(await store.finishTurn(source, end));
    const stale = { ...source, identity: { ...source.identity, revision: read.identity.revision } };

    expect(await store.branchChat(stale, 3)).toEqual({ outcome: 'conflict' });
  });

  it('cleans up after deleted and removed chats, and old receipts', async () => {
    const { root, store } = await open();
    const old = done(await store.createChat(WORKSPACE));
    done(await store.removeAll());
    let gone = done(await store.createChat(WORKSPACE));
    gone = done(await store.reserveTurn(gone, start));
    done(await store.deleteChat(gone.identity));
    let kept = done(await store.createChat(WORKSPACE));
    kept = done(await store.reserveTurn(kept, start));
    // A second store, as cleanup has one of its own.
    const upkeep = await ChatStore.open({ root, workerFile });
    stores.push(upkeep);

    expect(await upkeep.tidyAll(() => false, Date.now() + 8 * 24 * 60 * 60 * 1000)).toBeGreaterThan(
      0,
    );
    const sqlite = (await import('node:sqlite')) as SqliteModule;
    const db = new sqlite.DatabaseSync(join(root, CHATS_FOLDER, CHATS_FILE), { readOnly: true });
    const count = (sql: string, ...values: string[]): number =>
      Number(db.prepare(sql).get(...values)?.n);
    expect(count('select count(*) as n from record where chat = ?', gone.identity.chat)).toBe(0);
    expect(count('select count(*) as n from chat where id = ?', gone.identity.chat)).toBe(1);
    // A deleted chat keeps no words of its own in its row.
    expect(
      count('select count(*) as n from chat where id = ? and first is null', gone.identity.chat),
    ).toBe(1);
    expect(count('select count(*) as n from chat where id = ?', old.identity.chat)).toBe(0);
    expect(count('select count(*) as n from record where chat = ?', kept.identity.chat)).toBe(2);
    expect(count('select count(*) as n from receipt')).toBe(0);
    db.close();
    expect(await store.readChat(gone.identity.chat)).toEqual({ outcome: 'deleted' });
    expect(done(await store.readChat(kept.identity.chat)).identity).toEqual(kept.identity);
    expect(await upkeep.quickCheck()).toEqual({ outcome: 'done', value: { ok: true } });
    // An operation sent before its receipt could have been removed is unknown.
    expect(await store.outcomeOf(ChatStore.newOperation(), Date.now())).toEqual({
      outcome: 'unknown',
    });
  });

  it('keeps receipts younger than their age', async () => {
    const { root, store } = await open();
    const chat = done(await store.createChat(WORKSPACE));
    const op = ChatStore.newOperation();
    done(await store.reserveTurn(chat, start, op));
    await store.tidyAll();

    expect(done(await store.outcomeOf(op, Date.now())).found).toBe(true);
    expect(root).toBeTruthy();
  });

  it('says so of a chat that is not there', async () => {
    const { store } = await open();
    expect(await store.readChat('b'.repeat(32))).toEqual({ outcome: 'missing' });
  });

  it('refuses a new chat once the database has reached its largest size', async () => {
    const { store } = await open(1);
    expect(await store.createChat(WORKSPACE)).toEqual({ outcome: 'full' });
  });

  it('has room again once a deleted chat is cleaned up', async () => {
    const { root, store } = await open();
    let chat = done(await store.createChat(WORKSPACE));
    chat = done(await store.reserveTurn(chat, start));
    chat = done(await store.appendNote(chat, { key: 'a', value: 'x'.repeat(2 * 1024 * 1024) }));
    await store.close();
    const limit = 1024 * 1024;
    const full = await ChatStore.open({ root, workerFile, maxDbBytes: limit });
    stores.push(full);
    expect(await full.createChat(WORKSPACE)).toEqual({ outcome: 'full' });
    done(await full.deleteChat(done(await full.readChat(chat.identity.chat)).identity));
    await full.tidyAll();
    await full.close();

    const again = await ChatStore.open({ root, workerFile, maxDbBytes: limit });
    stores.push(again);
    expect((await again.createChat(WORKSPACE)).outcome).toBe('done');
  });
});
