import { type Message, PROTOCOL_VERSION, isResponse, parseMessage } from '@icode/protocol';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { Tool } from './agentLoop.js';
import { MIN_SQLITE, type SqliteModule } from './chatDb.js';
import { ChatStore } from './chatStore.js';
import { type ServerOptions, serve } from './server.js';
import { openStore } from './storage.js';
import { diskFiles } from './storeFiles.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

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

describe.skipIf(!supported)('a conversation saved by the engine as it goes', () => {
  // The worker runs the built file: the test script builds first.
  const workerFile = fileURLToPath(new URL('../dist/chatWorker.js', import.meta.url));
  const WORKSPACE = 'c'.repeat(64);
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

  /** A client connected to a core that saves chats in a folder of its own. */
  async function connect(
    replies: readonly ScriptedReply[],
    tools: readonly Tool[],
    openChats: ServerOptions['openChats'] = (at) => ChatStore.open({ root: at, workerFile }),
  ) {
    const root = await mkdtemp(join(tmpdir(), 'icode-engine-saving-'));
    roots.push(root);
    const model = createScriptedModel(replies);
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
    const send = (message: unknown): void => {
      queue.push(message === null ? null : `${JSON.stringify(message)}\n`);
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
      model,
      tools,
      createConversationId: () => 'c1',
      info: { name: 'test-core', version: '0' },
      log: (text) => logged.push(text),
      openStore: (storage) => openStore({ files: diskFiles, ...storage, app: '0' }),
      openChats,
    });
    const response = async (id: number): Promise<Message> => {
      for (;;) {
        const found = received.find((message) => isResponse(message) && message.id === id);
        if (found) {
          return found;
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        client: { name: 'test', version: '0' },
        storage: { root, workspace: WORKSPACE },
      },
    });
    const initialized = await response(1);
    send({ jsonrpc: '2.0', id: 2, method: 'conversation/create' });
    await response(2);
    const chat = async (id: number, text: string) => {
      send({
        jsonrpc: '2.0',
        id,
        method: 'chat/send',
        params: { conversationId: 'c1', text },
      });
      return response(id);
    };
    return {
      root,
      model,
      initialized,
      logged,
      received,
      chat,
      end: async () => {
        send(null);
        await closed;
      },
    };
  }

  it('saves each turn with its tool steps, and the saved chat is what the model was sent', async () => {
    const read: Tool = {
      definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
      changes: false,
      run: () => Promise.resolve({ content: '1: x', summary: 'lines 1 to 1 of 1' }),
    };
    const client = await connect(
      [
        { steps: [{ text: 'I will look.' }, { tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [{ text: 'It says x.' }] },
        { steps: [{ text: 'Yes.' }] },
      ],
      [read],
    );

    expect(await client.chat(3, 'What is in a.ts?')).toMatchObject({
      result: { stopReason: 'end' },
    });
    expect(await client.chat(4, 'Sure?')).toMatchObject({ result: { stopReason: 'end' } });
    await client.end();
    const store = await ChatStore.open({ root: client.root, workerFile });
    stores.push(store);
    const listed = await store.listChats(WORKSPACE);
    const id = listed.outcome === 'done' ? listed.value.entries[0]?.chat : undefined;
    const saved = await store.readChat(id ?? '');
    if (saved.outcome !== 'done') {
      throw new Error(
        `expected a saved chat, got ${saved.outcome}: ${client.logged.join(' | ')} ${JSON.stringify(client.received.filter((m) => isResponse(m) && m.id === 1))}`,
      );
    }
    const asked = client.model.asked[2]?.messages ?? [];

    expect(listed.outcome === 'done' ? listed.value.entries.length : 0).toBe(1);
    // The last request held every saved message but the reply to it.
    expect(saved.value.reading.messages.slice(0, -1)).toEqual(asked);
    expect(saved.value.reading.messages.at(-1)).toMatchObject({ role: 'assistant' });
    expect(saved.value.reading.display.map(({ kind }) => kind)).toEqual([
      'user',
      'reply',
      'tool',
      'reply',
      'user',
      'reply',
    ]);
  });

  const reading: Tool = {
    definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
    changes: false,
    run: () => Promise.resolve({ content: '1: x' }),
  };
  const savedChat = async (root: string) => {
    const store = await ChatStore.open({ root, workerFile });
    stores.push(store);
    const listed = await store.listChats(WORKSPACE);
    const saved = await store.readChat(
      listed.outcome === 'done' ? (listed.value.entries[0]?.chat ?? '') : '',
    );
    if (saved.outcome !== 'done') {
      throw new Error(`expected a saved chat, got ${saved.outcome}`);
    }
    return saved.value;
  };

  it('does not save the text of an earlier reply again with the end of the turn', async () => {
    const client = await connect(
      [
        { steps: [{ text: 'I will look.' }, { tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [] },
      ],
      [reading],
    );
    await client.chat(3, 'What is in a.ts?');
    await client.end();
    const saved = await savedChat(client.root);

    // The last reply wrote nothing: it is saved empty, not with the first one's words.
    expect(
      saved.reading.display.flatMap((entry) => (entry.kind === 'reply' ? [entry.text] : [])),
    ).toEqual(['I will look.', '']);
  });

  it('tells the client that nothing is saved when the saved chats cannot be opened', async () => {
    const client = await connect([{ steps: [{ text: 'Hi.' }] }], [], () =>
      Promise.reject(new Error('no database here')),
    );

    expect(client.initialized).toMatchObject({
      result: { savedChats: { state: 'off', why: 'refused', reason: 'failed' } },
    });
    expect(await client.chat(3, 'Hello')).toMatchObject({ result: { stopReason: 'end' } });
    await client.end();
  });
});
