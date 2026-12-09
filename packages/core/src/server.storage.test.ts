import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  type StorageConfig,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SNAPSHOT_FOLDER,
  type SavedChatsStore,
  type ServerOptions,
  type ToolOffer,
  serve,
} from './server.js';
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
function connect(
  options: Pick<
    ServerOptions,
    'openStore' | 'openChats' | 'openTools' | 'shutdownTimeoutMs' | 'idleMs'
  > & {
    failWrites?: boolean;
  } = {},
) {
  const { failWrites = false, ...serverOptions } = options;
  const received: Message[] = [];
  const logged: string[] = [];
  const waiters: (() => void)[] = [];
  const queue: (string | null | Error)[] = [];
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
      } else if (next instanceof Error) {
        throw next;
      } else {
        yield next;
      }
    }
  }
  const feed = (item: string | null | Error): void => {
    queue.push(item);
    wake?.();
  };
  const closed = serve({
    input: input(),
    write: (text) => {
      if (failWrites) {
        throw new Error('the client is gone');
      }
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
    ...serverOptions,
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
    /** Makes reading from the client fail. */
    breakInput: (error: Error) => {
      feed(error);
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
      result: {
        protocolVersion: PROTOCOL_VERSION,
        core: INFO,
        savedChats: { state: 'on' },
        tools: [],
      },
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

  it('waits at the end for a cleanup that is running, until it is done', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sweeping = false;
    files.before = async (step) => {
      if (step === `removeFolder ${HOME}/1`) {
        sweeping = true;
        await held;
      }
    };
    const client = connect({ ...onMemory(files), shutdownTimeoutMs: 60_000 });
    client.send(initialize(1, STORAGE));
    await client.response(1);
    let ended = false;
    void client.closed.then(() => {
      ended = true;
    });

    client.end();
    await vi.waitFor(() => {
      expect(sweeping).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(ended).toBe(false);
    release?.();
    await client.closed;
    expect(files.paths()).not.toContain(`${HOME}/1/`);
  });

  it('starts no cleanup when the store opens after the client has stopped sending', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    const memory = onMemory(files);
    let open: (() => void) | undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const client = connect({
      openStore: async (storage) => {
        await opened;
        return memory.openStore(storage);
      },
      shutdownTimeoutMs: 60_000,
    });

    client.send(initialize(1, STORAGE));
    await vi.waitFor(() => {
      expect(client.received).toEqual([]);
    });
    client.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    open?.();
    await client.closed;

    // The older generation is still there: it waits for the next start.
    expect(files.paths()).toContain(`${HOME}/1/`);
    expect(files.log.filter((step) => step.startsWith('remove'))).toEqual([]);
  });

  it('waits for a running cleanup also when the connection has failed', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sweeping = false;
    files.before = async (step) => {
      if (step === `removeFolder ${HOME}/1`) {
        sweeping = true;
        await held;
      }
    };
    // Every write to the client fails, so the answer to the first request does.
    const client = connect({ ...onMemory(files), shutdownTimeoutMs: 60_000, failWrites: true });
    let ended = false;
    client.closed
      .catch(() => undefined)
      .finally(() => {
        ended = true;
      });

    client.send(initialize(1, STORAGE));
    await vi.waitFor(() => {
      expect(sweeping).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(ended).toBe(false);
    release?.();
    await expect(client.closed).rejects.toThrow('the client is gone');
    expect(files.paths()).not.toContain(`${HOME}/1/`);
  });

  it.each(['input', 'output'] as const)(
    'waits for a store that is still being opened when the %s fails, and starts no cleanup after',
    async (side) => {
      const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
      files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
      const memory = onMemory(files);
      let open: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let opening = false;
      let opened = false;
      const client = connect({
        openStore: async (storage) => {
          opening = true;
          await gate;
          const store = await memory.openStore(storage);
          opened = true;
          return store;
        },
        shutdownTimeoutMs: 60_000,
        failWrites: side === 'output',
      });
      let ended = false;
      client.closed
        .catch(() => undefined)
        .finally(() => {
          ended = true;
        });

      client.send(initialize(1, STORAGE));
      await vi.waitFor(() => {
        expect(opening).toBe(true);
      });
      if (side === 'input') {
        client.breakInput(new Error('the input broke'));
      } else {
        // Answered with a refusal, and writing that answer fails.
        client.send({ jsonrpc: '2.0', id: 2, method: 'conversation/create' });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The opening has not ended, and neither has the connection.
      expect(ended).toBe(false);
      expect(opened).toBe(false);
      open?.();
      await expect(client.closed).rejects.toThrow(
        side === 'input' ? 'the input broke' : 'the client is gone',
      );
      // The store was opened before the end, and nothing was removed after.
      expect(opened).toBe(true);
      expect(files.paths()).toContain(`${HOME}/1/`);
      expect(files.log.filter((step) => step.startsWith('remove'))).toEqual([]);
    },
  );

  it('stops waiting for a store that is being opened when the time for the end is over', async () => {
    const client = connect({
      openStore: () => new Promise(() => undefined),
      shutdownTimeoutMs: 30,
    });

    client.send(initialize(1, STORAGE));
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.breakInput(new Error('the input broke'));

    await expect(client.closed).rejects.toThrow('the input broke');
  });

  it('stops waiting for a cleanup when the time for the end is over', async () => {
    const files = new MemoryFiles(ROOT, HOME, `${HOME}/1`, `${HOME}/2`);
    files.put(`${HOME}/icode-store`, new TextEncoder().encode('{"format":1}\n'));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    files.before = async (step) => {
      if (step === `removeFolder ${HOME}/1`) {
        await held;
      }
    };
    const client = connect({ ...onMemory(files), shutdownTimeoutMs: 30 });
    client.send(initialize(1, STORAGE));
    await client.response(1);

    client.end();
    await client.closed;

    expect(files.paths()).toContain(`${HOME}/1/`);
    release?.();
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
        tools: [],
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

describe('the place for snapshots of the workspace', () => {
  /** Starts a core with a workspace, and gives what the tools were offered. */
  async function offered(storage: unknown, openStoreFails = false): Promise<ToolOffer[]> {
    const offers: ToolOffer[] = [];
    const memory = onMemory(new MemoryFiles(ROOT));
    const client = connect({
      openStore: openStoreFails
        ? () => Promise.reject(new StorageRefused('root-not-absolute'))
        : memory.openStore,
      openTools: (_workspace, offer) => {
        offers.push(offer);
        return Promise.resolve({ names: [], forConversation: () => ({ tools: [] }) });
      },
    });
    const message = initialize(1, storage);
    client.send({
      ...message,
      params: { ...message.params, approvals: true, workspace: { folders: ['/work'] } },
    });
    await client.response(1);
    client.end();
    await client.closed;
    return offers;
  }

  it('is a folder of its own in the storage, named by the workspace', async () => {
    expect(await offered(STORAGE)).toEqual([
      { changes: true, commands: false, snapshots: join(ROOT, SNAPSHOT_FOLDER, WORKSPACE) },
    ]);
  });

  it('is not given without a storage, or with one that cannot be used', async () => {
    expect(await offered(undefined)).toEqual([{ changes: true, commands: false }]);
    expect(await offered(STORAGE, true)).toEqual([{ changes: true, commands: false }]);
  });
});

describe('tidying the saved chats when the connection is quiet', () => {
  /** Stores that note how they were tidied and closed. The first is the one chats are saved in. */
  function stores(tidyAll: (stop: () => boolean) => Promise<number>) {
    const opened: {
      tidied: number;
      closed: boolean;
      stopped: boolean;
      checkpoint?: boolean | undefined;
    }[] = [];
    const openChats = (): Promise<SavedChatsStore> => {
      const notes: (typeof opened)[number] = { tidied: 0, closed: false, stopped: false };
      opened.push(notes);
      return Promise.resolve({
        tidyAll: async (stop: () => boolean) => {
          notes.tidied += 1;
          const removed = await tidyAll(stop);
          notes.stopped = stop();
          return removed;
        },
        close: (options?: { checkpoint?: boolean }) => {
          notes.closed = true;
          notes.checkpoint = options?.checkpoint;
          return Promise.resolve();
        },
      } as unknown as SavedChatsStore);
    };
    return { opened, openChats };
  }

  it('tidies once on a store of its own, opened for it and closed after', async () => {
    const memory = onMemory(new MemoryFiles(ROOT));
    const { opened, openChats } = stores(() => Promise.resolve(3));
    const client = connect({ ...memory, openChats, idleMs: 10 });
    client.send(initialize(1, STORAGE));
    await client.response(1);

    await vi.waitFor(() => {
      expect(opened[1]?.closed).toBe(true);
    });
    // One quiet time is tidied once, however long it lasts.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(opened.length).toBe(2);
    expect(opened.map(({ tidied }) => tidied)).toEqual([0, 1]);
    // Closed without a full checkpoint, which would hold off the saves of the other store.
    expect(opened[1]?.checkpoint).toBe(false);
    client.end();
    await client.closed;
  });

  it('stops tidying between steps when the client sends, and answers it', async () => {
    const memory = onMemory(new MemoryFiles(ROOT));
    let begun = false;
    const { opened, openChats } = stores(async (stop) => {
      begun = true;
      while (!stop()) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return 0;
    });
    const client = connect({ ...memory, openChats, idleMs: 10 });
    client.send(initialize(1, STORAGE));
    await client.response(1);
    await vi.waitFor(() => {
      expect(begun).toBe(true);
    });

    client.send({ jsonrpc: '2.0', id: 2, method: 'nothing/here' });
    await client.response(2);
    await vi.waitFor(() => {
      expect(opened[1]).toMatchObject({ stopped: true, closed: true });
    });
    client.end();
    await client.closed;
  });
});
