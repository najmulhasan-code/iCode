import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CHATS_FILE, CHATS_FOLDER, MIN_SQLITE, type SqliteModule } from './chatDb.js';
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
    expect(workers[0]?.asked).toEqual([{ id: 0, op: 'size' }]);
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

    expect(workers[0]?.asked).toEqual([{ id: 0, op: 'size' }, { close: true }]);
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

  it('does nothing once closed', async () => {
    const { store, workers } = await fakeStore();
    const closing = store.close();
    await settle();
    expect(workers[0]?.asked).toEqual([{ close: true }]);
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
      await rm(root, { recursive: true, force: true });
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
    const [one, two] = await Promise.all([
      ChatStore.open({ root, workerFile }),
      ChatStore.open({ root, workerFile }),
    ]);

    expect(one.databaseId).toBe(two.databaseId);
    await Promise.all([one.close(), two.close()]);
  });
});
