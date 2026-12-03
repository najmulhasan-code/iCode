import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  type StorageConfig,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { type ServerOptions, serve } from './server.js';
import { StorageRefused, openStore } from './storage.js';
import { MemoryFiles } from './testing/memoryFiles.js';

const ROOT = '/given';
const HOME = `${ROOT}/saved-chats`;
const WORKSPACE = 'a'.repeat(64);
const STORAGE = { root: ROOT, workspace: WORKSPACE };
const INFO = { name: 'test-core', version: '1.2.3' };
const initialize = (id: number, storage?: unknown) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: 'test', version: '0' },
    ...(storage === undefined ? {} : { storage }),
  },
});

/** A client connected to a core that runs in this process. */
function connect(options: Pick<ServerOptions, 'openStore'> = {}) {
  const received: Message[] = [];
  const logged: string[] = [];
  const waiters: (() => void)[] = [];
  const queue: (string | null)[] = [];
  let wake: (() => void) | undefined;
  async function* input(): AsyncIterable<string> {
    for (;;) {
      const next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      } else if (next === null) {
        return;
      } else {
        yield next;
      }
    }
  }
  const feed = (item: string | null): void => {
    queue.push(item);
    wake?.();
  };
  const closed = serve({
    input: input(),
    write: (text) => {
      for (const line of text.split('\n')) {
        if (line !== '') {
          received.push(parseMessage(line));
        }
      }
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
    },
    info: INFO,
    log: (text) => logged.push(text),
    ...options,
  });
  return {
    received,
    logged,
    closed,
    send: (message: unknown) => {
      feed(`${JSON.stringify(message)}\n`);
    },
    end: () => {
      feed(null);
    },
    /** Waits until the core has answered the request with this id. */
    async response(id: number): Promise<Message> {
      for (;;) {
        const found = received.find((message) => isResponse(message) && message.id === id);
        if (found) {
          return found;
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
  };
}

/** Opens the store on a disk in memory, and notes what it was asked with. */
function onMemory(files: MemoryFiles) {
  const asked: StorageConfig[] = [];
  return {
    asked,
    openStore: (storage: StorageConfig) => {
      asked.push(storage);
      return openStore({
        files,
        ...storage,
        platform: 'linux',
        pause: () => Promise.resolve(),
      });
    },
  };
}

describe('the storage a client gives when it starts', () => {
  it('saves nothing when no storage is given, and does not ask for a store', async () => {
    const memory = onMemory(new MemoryFiles(ROOT));
    const client = connect(memory);

    client.send(initialize(1));

    expect(await client.response(1)).toMatchObject({
      result: { savedChats: { state: 'off', why: 'not-configured' } },
    });
    expect(memory.asked).toEqual([]);
    client.end();
    await client.closed;
  });

  it('saves nothing when this core cannot save, whatever storage is given', async () => {
    const client = connect();

    client.send(initialize(1, STORAGE));

    expect(await client.response(1)).toMatchObject({
      result: { savedChats: { state: 'off', why: 'not-configured' } },
    });
    client.end();
    await client.closed;
  });

  it('opens the store once with what was given, and says that chats are saved', async () => {
    const files = new MemoryFiles(ROOT);
    const memory = onMemory(files);
    const client = connect(memory);

    client.send(initialize(1, { ...STORAGE, more: 'is left out' }));

    expect(await client.response(1)).toStrictEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: PROTOCOL_VERSION, core: INFO, savedChats: { state: 'on' } },
    });
    expect(memory.asked).toStrictEqual([STORAGE]);
    expect(files.paths()).toContain(`${HOME}/icode-store`);
    client.end();
    await client.closed;
  });

  it('removes at the start what earlier runs left behind, without making the answer wait', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/1/left`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    files.before = async (step) => {
      if (step === `removeFolder ${HOME}/1/left`) {
        await held;
      }
    };
    const client = connect(onMemory(files));

    client.send(initialize(1, STORAGE));

    // The answer is there while the cleanup still waits for the disk.
    expect(await client.response(1)).toMatchObject({ result: { savedChats: { state: 'on' } } });
    expect(files.paths()).toContain(`${HOME}/1/`);
    release?.();
    client.end();
    await client.closed;
    expect(files.paths()).toEqual([`${ROOT}/`, `${HOME}/`, `${HOME}/2/`, `${HOME}/icode-store`]);
    expect(client.logged).toEqual([]);
  });

  it('tells what the cleanup could not remove as numbers, and fails nothing', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    files.put(`${HOME}/1/held`, new Uint8Array());
    files.before = (step) => {
      if (step === `remove ${HOME}/1/held`) {
        throw Object.assign(new Error(`EBUSY: resource busy, unlink '${HOME}/1/held'`), {
          code: 'EBUSY',
        });
      }
    };
    const client = connect(onMemory(files));

    client.send(initialize(1, STORAGE));
    await client.response(1);
    client.end();
    await client.closed;

    expect(client.logged).toEqual([
      'the cleanup at the start left 1 older generations and 0 files of deleted chats',
    ]);
  });

  it('tells a cleanup that failed by the code of the failure, and never with a path', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    let lists = 0;
    files.before = (step) => {
      if (step === `list ${HOME}`) {
        lists += 1;
        // The first listing is the opening of the store.
        if (lists > 1) {
          throw Object.assign(new Error(`EIO: i/o error, scandir '${HOME}'`), { code: 'EIO' });
        }
      }
    };
    const client = connect(onMemory(files));

    client.send(initialize(1, STORAGE));
    expect(await client.response(1)).toMatchObject({ result: { savedChats: { state: 'on' } } });
    client.end();
    await client.closed;

    expect(client.logged).toEqual(['the cleanup at the start failed: EIO']);
  });

  it('turns saving off when the storage is refused, with the reason and no path, and removes nothing', async () => {
    // A folder with the name of the store that is not marked as iCode's.
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    const before = files.paths();
    const client = connect(onMemory(files));

    client.send(initialize(1, STORAGE));

    expect(await client.response(1)).toStrictEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        core: INFO,
        savedChats: { state: 'off', why: 'refused', reason: 'store-not-ours' },
      },
    });
    client.end();
    await client.closed;
    expect(files.paths()).toEqual(before);
    expect(client.logged).toEqual(['saved chats are off: store-not-ours']);
  });

  it('tells a failure of the disk by its code', async () => {
    const client = connect({
      openStore: () => Promise.reject(new StorageRefused('failed', 'EACCES')),
    });

    client.send(initialize(1, STORAGE));

    expect(await client.response(1)).toMatchObject({
      result: { savedChats: { state: 'off', why: 'refused', reason: 'failed', code: 'EACCES' } },
    });
    expect(client.logged).toEqual(['saved chats are off: failed (EACCES)']);
    client.end();
    await client.closed;
  });

  it('tells any other failure of opening as failed, and nothing of what it said', async () => {
    const client = connect({
      openStore: () => Promise.reject(new Error(`cannot open ${ROOT}/secret`)),
    });

    client.send(initialize(1, STORAGE));

    expect(await client.response(1)).toMatchObject({
      result: { savedChats: { state: 'off', why: 'refused', reason: 'failed' } },
    });
    expect(JSON.stringify([client.received, client.logged])).not.toContain('secret');
    client.end();
    await client.closed;
  });

  it.each([
    ['no object', '/given'],
    ['without a workspace', { root: ROOT }],
    ['with a root that is no text', { root: 1, workspace: WORKSPACE }],
  ])('refuses the first request with a storage that is %s', async (_name, storage) => {
    const memory = onMemory(new MemoryFiles(ROOT));
    const client = connect(memory);

    client.send(initialize(1, storage));

    expect(await client.response(1)).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    expect(memory.asked).toEqual([]);
    // The client can ask again, as after any first request that was refused.
    client.send(initialize(2));
    expect(await client.response(2)).toMatchObject({ result: { core: INFO } });
    client.end();
    await client.closed;
  });

  it('takes one first request and no other request while the store is being opened', async () => {
    let open: (() => void) | undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const files = new MemoryFiles(ROOT);
    const memory = onMemory(files);
    const client = connect({
      openStore: async (storage) => {
        await opened;
        return memory.openStore(storage);
      },
    });

    client.send(initialize(1, STORAGE));
    client.send(initialize(2, STORAGE));
    client.send({ jsonrpc: '2.0', id: 3, method: 'conversation/create' });

    expect(await client.response(2)).toMatchObject({
      error: { code: CoreErrorCode.AlreadyInitialized },
    });
    expect(await client.response(3)).toMatchObject({
      error: { code: CoreErrorCode.NotInitialized },
    });
    expect(client.received.some((message) => isResponse(message) && message.id === 1)).toBe(false);
    open?.();
    expect(await client.response(1)).toMatchObject({ result: { savedChats: { state: 'on' } } });
    expect(memory.asked).toHaveLength(1);
    // From now on other requests are taken.
    client.send({ jsonrpc: '2.0', id: 4, method: 'conversation/create' });
    expect(await client.response(4)).toMatchObject({ result: {} });
    client.end();
    await client.closed;
  });
});
