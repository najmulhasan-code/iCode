import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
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
import { StorageRefused } from './storage.js';

const ROOT = '/given';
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
  options: Pick<ServerOptions, 'openChats' | 'openTools' | 'shutdownTimeoutMs' | 'idleMs'> & {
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

/** A database of saved chats that holds nothing, as a stand-in. */
const emptyStore = (): SavedChatsStore =>
  ({
    tidyAll: () => Promise.resolve(0),
    close: () => Promise.resolve(),
  }) as unknown as SavedChatsStore;

/** Opens a stand-in database, and notes the folders it was asked to open in. */
function onDisk() {
  const asked: string[] = [];
  return {
    asked,
    openChats: (root: string) => {
      asked.push(root);
      return Promise.resolve(emptyStore());
    },
  };
}

describe('the storage a client gives when it starts', () => {
  it('saves nothing when no storage is given, and opens no database', async () => {
    const disk = onDisk();
    const client = connect(disk);

    client.send(initialize(1));

    expect(await client.response(1)).toMatchObject({
      result: { savedChats: { state: 'off', why: 'not-configured' } },
    });
    expect(disk.asked).toEqual([]);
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

  it('opens the database once in the folder that was given, and says that chats are saved', async () => {
    const disk = onDisk();
    const client = connect(disk);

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
    expect(disk.asked).toStrictEqual([ROOT]);
    client.end();
    await client.closed;
  });

  it.each(['A'.repeat(64), 'a'.repeat(63), '../'.repeat(21) + 'a'])(
    'refuses a workspace %j that is not named by a hash, and opens nothing',
    async (workspace) => {
      const disk = onDisk();
      const client = connect(disk);

      client.send(initialize(1, { root: ROOT, workspace }));

      expect(await client.response(1)).toMatchObject({
        result: { savedChats: { state: 'off', why: 'refused', reason: 'workspace' } },
      });
      expect(disk.asked).toEqual([]);
      client.end();
      await client.closed;
    },
  );

  it.each(['input', 'output'] as const)(
    'waits for a database that is still being opened when the %s fails',
    async (side) => {
      let open: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let opening = false;
      let opened = false;
      const client = connect({
        openChats: async () => {
          opening = true;
          await gate;
          opened = true;
          return emptyStore();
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
      expect(opened).toBe(true);
    },
  );

  it('stops waiting for a database that is being opened when the time for the end is over', async () => {
    const client = connect({
      openChats: () => new Promise(() => undefined),
      shutdownTimeoutMs: 30,
    });

    client.send(initialize(1, STORAGE));
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.breakInput(new Error('the input broke'));

    await expect(client.closed).rejects.toThrow('the input broke');
  });

  it('turns saving off when the storage is refused, with the reason and no path', async () => {
    const client = connect({
      openChats: () => Promise.reject(new StorageRefused('store-not-ours')),
    });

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
    expect(client.logged).toEqual(['saved chats are off: store-not-ours']);
  });

  it('tells a failure of the disk by its code', async () => {
    const client = connect({
      openChats: () => Promise.reject(new StorageRefused('failed', 'EACCES')),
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
      openChats: () => Promise.reject(new Error(`cannot open ${ROOT}/secret`)),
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
    const disk = onDisk();
    const client = connect(disk);

    client.send(initialize(1, storage));

    expect(await client.response(1)).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    expect(disk.asked).toEqual([]);
    // The client can ask again, as after any first request that was refused.
    client.send(initialize(2));
    expect(await client.response(2)).toMatchObject({ result: { core: INFO } });
    client.end();
    await client.closed;
  });

  it('takes one first request and no other request while the database is being opened', async () => {
    let open: (() => void) | undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const disk = onDisk();
    const client = connect({
      openChats: async (root) => {
        await opened;
        return disk.openChats(root);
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
    expect(disk.asked).toHaveLength(1);
    // From now on other requests are taken.
    client.send({ jsonrpc: '2.0', id: 4, method: 'conversation/create' });
    expect(await client.response(4)).toMatchObject({ result: {} });
    client.end();
    await client.closed;
  });
});

describe('the place for snapshots of the workspace', () => {
  /** Starts a core with a workspace, and gives what the tools were offered. */
  async function offered(storage: unknown, openingFails = false): Promise<ToolOffer[]> {
    const offers: ToolOffer[] = [];
    const client = connect({
      openChats: openingFails
        ? () => Promise.reject(new StorageRefused('root-not-absolute'))
        : onDisk().openChats,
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
      {
        changes: true,
        commands: false,
        storage: ROOT,
        snapshots: join(ROOT, SNAPSHOT_FOLDER, WORKSPACE),
      },
    ]);
  });

  it('is not given without a storage, or with one that cannot be used, which is still kept from tools', async () => {
    const closed = { changes: true, commands: false, storage: ROOT };
    expect(await offered(undefined)).toEqual([{ changes: true, commands: false }]);
    expect(await offered(STORAGE, true)).toEqual([closed]);
    expect(await offered({ root: ROOT, workspace: '../elsewhere' })).toEqual([closed]);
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
    const { opened, openChats } = stores(() => Promise.resolve(3));
    const client = connect({ openChats, idleMs: 10 });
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
    let begun = false;
    const { opened, openChats } = stores(async (stop) => {
      begun = true;
      while (!stop()) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return 0;
    });
    const client = connect({ openChats, idleMs: 10 });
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
