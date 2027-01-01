import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { groupName } from './chats/chatFile.js';
import { SNAPSHOT_FOLDER, type ServerOptions, serve } from './server.js';
import type { ToolOffer } from './tools/toolSet.js';

const base = await mkdtemp(join(tmpdir(), 'icode-engine-storage-'));
afterAll(() => rm(base, { recursive: true, force: true, maxRetries: 10 }));
const ROOT = join(base, 'home');
const FOLDERS = ['/work/site'];
const STORAGE = { root: ROOT, folders: FOLDERS };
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
function connect(options: Pick<ServerOptions, 'openTools'> = {}) {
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

describe('the storage a client gives when it starts', () => {
  it('saves nothing when no storage is given', async () => {
    const client = connect();

    client.send(initialize(1));

    expect(await client.response(1)).toMatchObject({
      result: { savedChats: { state: 'off', why: 'not-configured' } },
    });
    client.end();
    await client.closed;
  });

  it('is made when it is not there, and chats are saved', async () => {
    const client = connect();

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
    expect(await readdir(ROOT)).toEqual(['chats']);
    client.end();
    await client.closed;
  });

  it('turns saving off when it cannot be used, with the reason and no path', async () => {
    const file = join(base, 'secret');
    await writeFile(file, '');
    for (const [root, why] of [
      [file, { reason: 'root-not-a-folder' }],
      [join(base, 'none', 'secret'), { reason: 'failed', code: 'ENOENT' }],
    ] as const) {
      const client = connect();
      client.send(initialize(1, { root, folders: FOLDERS }));

      expect(await client.response(1)).toMatchObject({
        result: { savedChats: { state: 'off', why: 'refused', ...why } },
      });
      client.end();
      await client.closed;
      expect(client.logged).toHaveLength(1);
      expect(JSON.stringify([client.received, client.logged])).not.toContain('secret');
    }
  });

  it.each([
    ['no object', '/given'],
    ['without folders', { root: ROOT }],
    ['with a folder that has no name', { root: ROOT, folders: [''] }],
    ['with a root that is no text', { root: 1, folders: FOLDERS }],
  ])('refuses the first request with a storage that is %s', async (_name, storage) => {
    const client = connect();

    client.send(initialize(1, storage));

    expect(await client.response(1)).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    // The client can ask again, as after any first request that was refused.
    client.send(initialize(2));
    expect(await client.response(2)).toMatchObject({ result: { core: INFO } });
    client.end();
    await client.closed;
  });

  it('takes one first request and no other request while the storage is looked at', async () => {
    const client = connect();

    client.send(initialize(1, STORAGE));
    client.send(initialize(2, STORAGE));
    client.send({ jsonrpc: '2.0', id: 3, method: 'conversation/create' });

    expect(await client.response(2)).toMatchObject({
      error: { code: CoreErrorCode.AlreadyInitialized },
    });
    expect(await client.response(3)).toMatchObject({
      error: { code: CoreErrorCode.NotInitialized },
    });
    expect(await client.response(1)).toMatchObject({ result: { savedChats: { state: 'on' } } });
    // From now on other requests are taken.
    client.send({ jsonrpc: '2.0', id: 4, method: 'conversation/create' });
    expect(await client.response(4)).toMatchObject({ result: {} });
    client.end();
    await client.closed;
  });
});

describe('the place for snapshots of the workspace', () => {
  /** Starts a core with a workspace, and gives what the tools were offered. */
  async function offered(storage: unknown): Promise<ToolOffer[]> {
    const offers: ToolOffer[] = [];
    const client = connect({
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

  it('is a folder of its own in the storage, named as the group of its chats', async () => {
    expect(await offered(STORAGE)).toEqual([
      {
        changes: true,
        commands: false,
        storage: ROOT,
        snapshots: join(ROOT, SNAPSHOT_FOLDER, groupName(FOLDERS)),
      },
    ]);
  });

  it('is not given without a storage, or with one that cannot be used, which is still kept from tools', async () => {
    const root = join(base, 'none', 'home');
    expect(await offered(undefined)).toEqual([{ changes: true, commands: false }]);
    expect(await offered({ root, folders: FOLDERS })).toEqual([
      { changes: true, commands: false, storage: root },
    ]);
  });
});
