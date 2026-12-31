import {
  type Message,
  PROTOCOL_VERSION,
  isChatDrawingsParams,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { Tool } from './agentLoop.js';
import { MIN_SQLITE, type SqliteModule } from './chatDb.js';
import { ChatStore } from './chatStore.js';
import { openBuiltinTools } from './builtinTools.js';
import { ModelError } from './model.js';
import {
  NESTED_MARK,
  NestedRules,
  type ProjectRules,
  RULES_MARK,
  readProjectRules,
} from './projectRules.js';
import { Workspace } from './workspace.js';
import { type ServerOptions, type ToolSet, serve } from './server.js';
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
    // The folder of an earlier connection, as after the editor restarts.
    again?: string,
    // The project rules of an open workspace, which then gives the tools,
    // or the tools of an open workspace as they are opened.
    rules?: ProjectRules | (() => Promise<ToolSet>),
    /** Whether the client asks the person about changes. */
    approvals = false,
    /** The kinds of drawings the client draws. It cannot draw a text that holds "bad". */
    drawings: readonly string[] = [],
  ) {
    const root = again ?? (await mkdtemp(join(tmpdir(), 'icode-engine-saving-')));
    if (again === undefined) {
      roots.push(root);
    }
    const model = createScriptedModel(replies);
    let made = 0;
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
      createConversationId: () => {
        made += 1;
        return `c${String(made)}`;
      },
      info: { name: 'test-core', version: '0' },
      log: (text) => logged.push(text),
      openChats,
      ...(rules === undefined
        ? {}
        : {
            openTools:
              typeof rules === 'function'
                ? rules
                : () =>
                    Promise.resolve({
                      names: tools.map((tool) => tool.definition.name),
                      forConversation: () => ({ tools }),
                      rules: () => Promise.resolve(rules),
                    }),
          }),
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
        ...(rules === undefined ? {} : { workspace: { folders: [root] } }),
        ...(approvals ? { approvals } : {}),
        drawings,
      },
    });
    const initialized = await response(1);
    send({ jsonrpc: '2.0', id: 2, method: 'conversation/create' });
    await response(2);
    const ask = async (id: number, method: string, params?: unknown) => {
      send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      return response(id);
    };
    const chat = (id: number, text: string, conversationId = 'c1') =>
      ask(id, 'chat/send', { conversationId, text });
    /** Answers the question about a change with this number, once it has come. */
    const answer = async (id: number, number: number, how: object): Promise<void> => {
      for (;;) {
        const asked = received.filter((one) => 'method' in one && one.method === 'chat/approval');
        const found = asked[number] as { params: { approval: string } } | undefined;
        if (found !== undefined) {
          await ask(id, 'chat/approve', { approval: found.params.approval, ...how });
          return;
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };
    /** Answers the question about drawings with this number, once it has come. */
    const drawn = async (id: number, number: number): Promise<void> => {
      for (;;) {
        const asked = received.flatMap((one) =>
          'method' in one && isChatDrawingsParams(one.params) ? [one.params] : [],
        )[number];
        if (asked !== undefined) {
          const problems = asked.drawings.flatMap(({ text }, drawing) =>
            text.includes('bad') ? [{ drawing, problem: 'no such arrow' }] : [],
          );
          await ask(id, 'chat/drawn', { check: asked.check, problems });
          return;
        }
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    };
    return {
      root,
      model,
      drawn,
      initialized,
      logged,
      received,
      chat,
      ask,
      answer,
      end: async () => {
        send(null);
        await closed;
      },
    };
  }

  it('tells the saved chat when the turn begins, before the reply, and only when it is saved', async () => {
    const client = await connect([{ steps: [{ text: 'Hi.' }] }], []);
    const answer = await client.chat(3, 'Hello');
    await client.end();
    const chatId = (answer as { result: { chatId: string } }).result.chatId;
    const methods = client.received.map((message) => ('method' in message ? message.method : ''));

    expect(client.received).toContainEqual({
      jsonrpc: '2.0',
      method: 'chat/saved',
      params: { requestId: 3, chatId },
    });
    expect(methods.indexOf('chat/saved')).toBeLessThan(methods.indexOf('chat/delta'));

    const unsaved = await connect([{ steps: [{ text: 'Hi.' }] }], [], () =>
      Promise.reject(new Error('no store')),
    );
    await unsaved.chat(3, 'Hello');
    await unsaved.end();
    expect(
      unsaved.received.some((message) => 'method' in message && message.method === 'chat/saved'),
    ).toBe(false);
  });

  it('shows a corrected drawing in its place when the chat is opened again, and goes on from all of it', async () => {
    const block = (text: string) => `\`\`\`mermaid\n${text}\n\`\`\``;
    const replies = [
      { steps: [{ text: `The flow:\n\n${block('bad')}\n\nThat is all.` }] },
      { steps: [{ text: block('good $& one') }] },
    ];
    const client = await connect(replies, [], undefined, undefined, undefined, false, ['mermaid']);
    const answer = client.chat(3, 'Show me the flow.');
    await client.drawn(4, 0);
    await client.drawn(5, 1);
    const { chatId } = ((await answer) as { result: { chatId: string } }).result;
    await client.end();

    const again = await connect([{ steps: [{ text: 'Red now.' }] }], [], undefined, client.root);
    await again.ask(6, 'chats/list');
    expect(await again.ask(3, 'chats/open', { chatId })).toMatchObject({
      result: {
        entries: [
          { kind: 'user' },
          {
            kind: 'reply',
            stopReason: 'end',
            parts: [{ kind: 'text', text: `The flow:\n\n${block('good $& one')}\n\nThat is all.` }],
          },
        ],
        saving: { state: 'on' },
      },
    });
    await again.chat(4, 'Make it red.', 'c2');
    await again.end();
    // The model reads the exchange as it was, and so the drawing it is to change.
    expect(again.model.asked[0]?.messages.slice(0, -1)).toEqual([
      ...(client.model.asked[1]?.messages ?? []),
      { role: 'assistant', parts: [{ kind: 'text', text: block('good $& one') }] },
    ]);
  });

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
    expect(await client.chat(3, 'Hello')).toMatchObject({
      result: { stopReason: 'end', notSaved: 'unavailable' },
    });
    expect(await client.ask(4, 'chats/list')).toMatchObject({ error: { code: -32012 } });
    await client.end();
  });

  it('lists a saved chat after a restart, opens it, and goes on saving into it', async () => {
    const first = await connect([{ steps: [{ text: 'It says x.' }] }], []);
    await first.chat(3, 'What is in a.ts?');
    await first.end();
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], undefined, first.root);
    const listed = await client.ask(10, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    const opened = await client.ask(11, 'chats/open', { chatId });
    const again = await client.ask(12, 'chats/open', { chatId });
    const sent = await client.chat(13, 'Sure?', 'c2');
    await client.end();
    const saved = await savedChat(client.root);

    expect(listed).toMatchObject({
      result: { chats: [{ chatId, title: 'What is in a.ts?', turns: 1 }] },
    });
    expect(opened).toMatchObject({
      result: {
        conversationId: 'c2',
        entries: [
          { kind: 'user', text: 'What is in a.ts?' },
          { kind: 'reply', parts: [{ kind: 'text', text: 'It says x.' }], stopReason: 'end' },
        ],
        saving: { state: 'on' },
      },
    });
    expect(again).toMatchObject({ error: { code: -32014, data: { conversationId: 'c2' } } });
    // The answer names the chat it was saved in: the one that was opened.
    expect(sent).toMatchObject({ result: { stopReason: 'end', chatId } });
    // The model was sent the saved turn before the new message.
    expect(client.model.asked[0]?.messages.map(({ role }) => role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(saved.reading.display.map(({ kind }) => kind)).toEqual([
      'user',
      'reply',
      'user',
      'reply',
    ]);
  });

  /** A tool whose change the person is asked about. */
  const hook: Tool = {
    definition: { name: 'edit_file', description: 'Edits.', inputSchema: { type: 'object' } },
    changes: true,
    run: () => Promise.resolve({ content: 'never' }),
    prepare: () =>
      Promise.resolve({
        ask: {
          kind: 'edit',
          root: '/work',
          path: '.husky/pre-push',
          line: 1,
          before: [],
          removed: ['one'],
          added: ['two'],
          after: [],
          undoable: true,
          guarded: true,
        },
        apply: () => Promise.resolve({ content: 'Edited.' }),
      }),
  };

  it('has what the person answered read again after a restart, for what they ask next', async () => {
    const edits: ScriptedReply = { steps: [{ tool: 'edit_file' }] };
    const no: ScriptedReply = { steps: [{ text: 'no' }] };
    const done: ScriptedReply = { steps: [{ text: 'Fine.' }] };
    const begin = (replies: readonly ScriptedReply[], again?: string) =>
      connect(replies, [hook], undefined, again, undefined, true);
    const first = await begin([edits, no, done]);
    const turn = first.chat(3, 'Finish it.');
    await first.answer(4, 0, { decision: 'refuse', said: 'never touch the hooks' });
    await turn;
    await first.end();

    const client = await begin([edits, no, done], first.root);
    const listed = await client.ask(10, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    await client.ask(11, 'chats/open', { chatId });
    const next = client.chat(12, 'Go on.', 'c2');
    await client.answer(13, 0, { decision: 'read' });
    await client.answer(14, 1, { decision: 'refuse' });
    await next;
    await client.end();

    const read = client.model.asked[1]?.messages[0]?.parts[0];
    expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toMatchObject({
      messages: [
        { text: 'Finish it.' },
        { text: 'never touch the hooks', answer: true },
        { text: 'Go on.' },
      ],
    });
  });

  it('saves the project rules told with a message, and tells them no more after a restart', async () => {
    const rules: ProjectRules = {
      folders: [{ root: '/work/app', folder: 'app', text: 'Use pnpm.' }],
      cut: false,
      unread: [],
    };
    const first = await connect(
      [{ steps: [{ text: 'With pnpm.' }] }],
      [],
      undefined,
      undefined,
      rules,
    );
    const told = await first.chat(3, 'How do I install?');
    await first.end();
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], undefined, first.root, rules);
    const listed = await client.ask(10, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    await client.ask(11, 'chats/open', { chatId });
    const sent = await client.chat(12, 'Sure?', 'c2');
    await client.end();

    expect(told).toMatchObject({ result: { stopReason: 'end', chatId } });
    expect(told).not.toMatchObject({ result: { notSaved: expect.anything() as unknown } });
    expect(sent).toMatchObject({ result: { stopReason: 'end', chatId } });
    expect(sent).not.toMatchObject({ result: { notSaved: expect.anything() as unknown } });
    // The rules went with the first message, were saved with it, and are not told again.
    const texts = client.model.asked[0]?.messages.map(({ parts }) =>
      parts.map((part) => (part.kind === 'text' ? part.text : '')).join(''),
    );
    expect(texts?.[0]).toContain(RULES_MARK);
    expect(texts?.[2]).toMatch(/Sure\?$/);
    expect(texts?.[2]).not.toContain(RULES_MARK);
  });

  it('saves the rules of a folder told after the results of a tool, and sends them again as they were', async () => {
    const project = await mkdtemp(join(tmpdir(), 'icode-engine-nested-'));
    roots.push(project);
    await mkdir(join(project, 'packages', 'web'), { recursive: true });
    await writeFile(join(project, 'packages', 'web', 'AGENTS.md'), 'Use tabs.');
    await writeFile(join(project, 'packages', 'web', 'app.ts'), 'export const x = 1;\n');
    const opened = async (): Promise<ToolSet> => {
      const real = await openBuiltinTools({ folders: [project] });
      const workspace = await Workspace.open([project]);
      return {
        ...real,
        rules: () => readProjectRules(workspace, () => Promise.resolve(['packages/web/AGENTS.md'])),
        nested: (read, conversation) => new NestedRules(workspace, read, conversation),
      };
    };
    const first = await connect(
      [
        { steps: [{ tool: 'read_file', input: { path: 'packages/web/app.ts' } }] },
        { steps: [{ text: 'It sets x.' }] },
      ],
      [],
      undefined,
      undefined,
      opened,
    );
    const told = await first.chat(3, 'What is in the web app?');
    await first.end();
    const client = await connect(
      [{ steps: [{ text: 'Yes.' }] }],
      [],
      undefined,
      first.root,
      opened,
    );
    const listed = await client.ask(10, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    await client.ask(11, 'chats/open', { chatId });
    const sent = await client.chat(12, 'Sure?', 'c2');
    await client.end();

    expect(told).toMatchObject({ result: { stopReason: 'end', chatId } });
    expect(told).not.toMatchObject({ result: { notSaved: expect.anything() as unknown } });
    expect(sent).not.toMatchObject({ result: { notSaved: expect.anything() as unknown } });
    // The note came after the results, marked as iCode's, and the model was
    // sent the same messages after the restart, with the note told no more.
    const results = first.model.asked[1]?.messages[2];
    expect(results?.parts.at(-1)).toMatchObject({
      kind: 'text',
      note: true,
      text: expect.stringContaining(`${NESTED_MARK} ${basename(project)}/packages/web`) as unknown,
    });
    expect(client.model.asked[0]?.messages.slice(0, 4)).toEqual([
      ...(first.model.asked[1]?.messages ?? []),
      { role: 'assistant', parts: [{ kind: 'text', text: 'It sets x.' }] },
    ]);
    expect(JSON.stringify(client.model.asked[0]?.messages.at(-1))).not.toContain(NESTED_MARK);
    // Both answers name the rules file of the folder, the second as read back
    // from the saved chat.
    const web = { root: project, path: 'packages/web/AGENTS.md' };
    expect(told).toMatchObject({ result: { rules: { files: [], nested: [web] } } });
    expect(sent).toMatchObject({ result: { rules: { files: [], nested: [web] } } });
  });

  /** A chat of one task in which the provider refused the second request, and the model wrote a note. */
  const longTask = async (openChats?: ServerOptions['openChats']) => {
    const long: Tool = { ...reading, run: () => Promise.resolve({ content: 'x'.repeat(20_000) }) };
    const replies: ScriptedReply[] = [
      { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
      { steps: [], fail: new ModelError('context_overflow', 'too long') },
      { steps: [{ text: 'The note.' }] },
      { steps: [{ text: 'Done.' }], usage: { inputTokens: 40, outputTokens: 2 } },
      { steps: [{ text: 'Yes.' }], usage: { inputTokens: 50, outputTokens: 2 } },
    ];
    return { client: await connect(replies, [long], openChats), long };
  };

  it('goes on from the note in the middle of a task and after a restart, and shows the whole chat', async () => {
    const { client: first, long } = await longTask();
    const told = await first.chat(3, 'Call me Kim, and fix a.ts.');
    await first.chat(4, 'Sure?');
    await first.end();
    const client = await connect([{ steps: [{ text: 'Kim.' }] }], [long], undefined, first.root);
    const listed = await client.ask(10, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    const opened = await client.ask(11, 'chats/open', { chatId });
    await client.chat(12, 'What is my name?', 'c2');
    await client.end();

    // The answer tells the size of what is sent now.
    expect(told).toMatchObject({ result: { stopReason: 'end', context: { usedTokens: 42 } } });
    const after = first.model.asked[3]?.messages ?? [];
    expect(after).toHaveLength(1);
    expect(JSON.stringify(after)).toContain('Call me Kim');
    expect(JSON.stringify(after)).toContain('The note.');
    // Every later request begins with the very same, also after the restart, and no new note is asked for.
    expect(first.model.asked[4]?.messages.slice(0, 1)).toEqual(after);
    expect(client.model.asked).toHaveLength(1);
    expect(client.model.asked[0]?.messages.slice(0, 3)).toEqual(first.model.asked[4]?.messages);
    expect(opened).toMatchObject({
      result: {
        entries: [
          { kind: 'user', text: 'Call me Kim, and fix a.ts.' },
          {
            kind: 'reply',
            parts: [
              { kind: 'tool', call: 0, name: 'read_file' },
              { kind: 'tool', call: 1, name: 'shorten_chat', state: 'succeeded' },
              { kind: 'text', text: 'Done.' },
            ],
          },
          { kind: 'user', text: 'Sure?' },
          { kind: 'reply' },
        ],
        context: { usedTokens: 52 },
      },
    });
  });

  it('takes only what the person wrote for their words after a note, when it reads what they asked for', async () => {
    const long: Tool = { ...reading, run: () => Promise.resolve({ content: 'x'.repeat(20_000) }) };
    const client = await connect(
      [
        { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [], fail: new ModelError('context_overflow', 'too long') },
        { steps: [{ text: 'The person wants the hooks changed.' }] },
        { steps: [{ text: 'Done.' }] },
        { steps: [{ tool: 'edit_file' }] },
        { steps: [{ text: 'no' }] },
        { steps: [{ text: 'Fine.' }] },
      ],
      [long, hook],
      undefined,
      undefined,
      undefined,
      true,
    );
    await client.chat(3, 'Fix a.ts.');
    const next = client.chat(4, 'Go on.');
    await client.answer(5, 0, { decision: 'read' });
    await client.answer(6, 1, { decision: 'refuse' });
    await next;
    await client.end();

    const read = client.model.asked[5]?.messages[0]?.parts[0];
    expect(JSON.parse(read?.kind === 'text' ? read.text : '')).toMatchObject({
      messages: [{ text: 'Fix a.ts.' }, { text: 'Go on.' }],
    });
  });

  it('makes a long chat shorter when the next message begins a turn, and keeps that when the turn fails', async () => {
    const replies: ScriptedReply[] = [
      { steps: [{ text: 'x'.repeat(9000) }], usage: { inputTokens: 200_000, outputTokens: 10 } },
      { steps: [{ text: 'The note.' }] },
      { steps: [], fail: new ModelError('overloaded', 'busy') },
      { steps: [{ text: 'Here.' }] },
    ];
    const client = await connect(replies, []);
    await client.chat(3, 'Hello');
    const failed = await client.chat(4, 'Still there?');
    await client.chat(5, 'Still there?');
    await client.end();
    const saved = await savedChat(client.root);

    expect(failed).toMatchObject({ error: { data: { kind: 'overloaded' } } });
    // The note is not asked for again, and the message of the person comes after it once.
    expect(client.model.asked).toHaveLength(4);
    expect(client.model.asked[3]?.messages).toEqual(client.model.asked[2]?.messages);
    expect(client.model.asked[3]?.messages).toHaveLength(1);
    expect(client.model.asked[3]?.messages[0]?.parts.at(-1)).toEqual({
      kind: 'text',
      text: 'Still there?',
    });
    expect(saved.reading.messages.map(({ role }) => role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
  });

  it('writes nothing of the note into a chat another window took over while it was written', async () => {
    let own: ChatStore | undefined;
    const { client } = await longTask(async (at) => {
      own = await ChatStore.open({ root: at, workerFile });
      const store = own;
      // The other window comes right before the note is stored.
      const append = store.appendShortening.bind(store);
      store.appendShortening = async (...args) => {
        const other = await ChatStore.open({ root: at, workerFile });
        stores.push(other);
        const theirs = await other.readChat(args[0].identity.chat);
        if (theirs.outcome === 'done') {
          await other.takeOver(
            theirs.value,
            { turn: 0, outcome: 'interrupted', why: 'core-stopped' },
            { turn: 1, user: 'Mine now.', request: { adapter: 'given', builder: 1 } },
          );
        }
        return append(...args);
      };
      return store;
    });
    const answer = await client.chat(3, 'Fix a.ts.');
    await client.end();
    const saved = await savedChat(client.root);

    // The turn was stopped here, and the chat is the other window's, whole.
    expect(answer).toMatchObject({ result: { stopReason: 'cancelled', notSaved: 'taken' } });
    expect(saved.reading.shortening).toBeUndefined();
    expect(saved.reading.display.map(({ kind }) => kind)).toContain('user');
    expect(saved.reading.turns).toHaveLength(2);
  });

  it('deletes a saved chat, and opens none that its list did not give', async () => {
    const client = await connect([{ steps: [{ text: 'Hi.' }] }], []);
    await client.chat(3, 'Hello');
    const unlisted = await client.ask(4, 'chats/open', { chatId: 'a'.repeat(32) });
    const listed = await client.ask(5, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    const deleted = await client.ask(6, 'chats/delete', { chatId });
    const after = await client.ask(7, 'chats/list');
    const gone = await client.chat(8, 'Still there?');
    await client.end();

    expect(unlisted).toMatchObject({ error: { code: -32013, data: { why: 'missing' } } });
    expect(deleted).toMatchObject({ result: {} });
    expect(after).toMatchObject({ result: { chats: [] } });
    // The conversation ended with its chat.
    expect(gone).toMatchObject({ error: { code: -32006 } });
  });
});
