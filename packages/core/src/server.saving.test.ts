import {
  type Message,
  PROTOCOL_VERSION,
  isChatDrawingsParams,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Tool } from './loop/agentLoop.js';
import { ChatFile, type ChatGroup, openChatGroup } from './chats/chatFile.js';
import { ChatLocks } from './chats/chatLock.js';
import { openBuiltinTools } from './tools/builtinTools.js';
import { ModelError } from './providers/model.js';
import {
  NESTED_MARK,
  NestedRules,
  type ProjectRules,
  RULES_MARK,
  readProjectRules,
} from './context/projectRules.js';
import { type JournalKind, encodeLine } from './chats/journal.js';
import { turnEndBody, turnStartBody } from './chats/sessionRecords.js';
import { Workspace } from './tools/workspace.js';
import { serve } from './server.js';
import type { ToolSet } from './tools/toolSet.js';
import { imagesIn } from './images/images.js';
import { picture } from './testing/pictures.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';

// Each test starts the engine anew and writes each chat to the disk, which can take seconds on a busy machine.
describe('a conversation saved by the engine as it goes', { timeout: 30_000 }, () => {
  const FOLDERS = ['/work/site'];
  const roots: string[] = [];
  afterAll(async () => {
    for (const root of roots) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  /** A file, where no chat can be saved. */
  const noFolder = async (): Promise<string> => {
    const folder = await mkdtemp(join(tmpdir(), 'icode-engine-none-'));
    roots.push(folder);
    await writeFile(join(folder, 'file'), '');
    return join(folder, 'file');
  };

  /** The one chat saved in a folder, and its group. */
  const savedChat = async (root: string): Promise<ChatFile> => {
    const group: ChatGroup = await openChatGroup(root, FOLDERS);
    const files = (await readdir(join(root, 'chats', group.name))).filter((name) =>
      name.endsWith('.jsonl'),
    );
    expect(files).toHaveLength(1);
    const saved = await ChatFile.open(group, (files[0] ?? '').replace(/\.jsonl$/, ''));
    if (saved.outcome !== 'done') {
      throw new Error(`expected a saved chat, got ${saved.outcome}`);
    }
    return saved.value;
  };

  /** A client connected to a core that saves chats in a folder of its own. */
  async function connect(
    replies: readonly ScriptedReply[],
    tools: readonly Tool[],
    // The folder of an earlier connection, as after the editor restarts.
    again?: string,
    // The project rules of an open workspace, which then gives the tools,
    // or the tools of an open workspace as they are opened.
    rules?: ProjectRules | (() => Promise<ToolSet>),
    /** Whether the client asks the person about changes. */
    approvals = false,
    /** The kinds of drawings the client draws. It cannot draw a text that holds "bad". */
    drawings: readonly string[] = [],
    /** The folders that are open in the window of the client. */
    folders: readonly string[] = FOLDERS,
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
        storage: { root, folders },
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

    const unsaved = await connect([{ steps: [{ text: 'Hi.' }] }], [], await noFolder());
    await unsaved.chat(3, 'Hello');
    await unsaved.end();
    expect(
      unsaved.received.some((message) => 'method' in message && message.method === 'chat/saved'),
    ).toBe(false);
  });

  it('goes on with the images of a chat that is opened again, and gives them to be shown', async () => {
    const first = picture('first').toString('base64');
    const second = picture('second', 40, 30).toString('base64');
    const client = await connect([{ steps: [{ text: 'A house.' }] }], []);
    const answer = await client.ask(3, 'chat/send', {
      conversationId: 'c1',
      text: '',
      images: [{ data: first }, { data: second }],
    });
    await client.end();
    const chatId = (answer as { result: { chatId: string } }).result.chatId;

    const again = await connect([{ steps: [{ text: 'Red.' }] }], [], client.root);
    const opened = await again.ask(3, 'chats/open', { chatId });
    const images = [
      { type: 'image/png', width: 800, height: 600 },
      { type: 'image/png', width: 40, height: 30 },
    ];
    expect(opened).toMatchObject({
      result: { entries: [{ kind: 'user', text: '', images }, { kind: 'reply' }] },
    });
    const { conversationId, entries } = (
      opened as { result: { conversationId: string; entries: { images: { id: string }[] }[] } }
    ).result;
    const [id] = entries[0]?.images.map((image) => image.id) ?? [];
    expect(await again.ask(4, 'chat/image', { conversationId, image: id })).toMatchObject({
      result: { data: first },
    });
    expect(
      await again.ask(5, 'chat/image', { conversationId, image: '0'.repeat(64) }),
    ).toMatchObject({ result: {} });
    await again.chat(6, 'Which colour?', conversationId);
    await again.end();

    expect(again.model.asked[0]?.messages[0]?.parts).toMatchObject([{ text: '', images }]);
  });

  it('goes on with an image that a tool gave when the chat is opened again', async () => {
    const read = { steps: [{ tool: 'read_file', input: { path: 'shot.png' } }] };
    const work = await mkdtemp(join(tmpdir(), 'icode-engine-images-'));
    roots.push(work);
    await writeFile(join(work, 'shot.png'), picture('shot'));
    const replies = [read, { steps: [{ text: 'A house.' }] }];
    const client = await connect(replies, [], undefined, () =>
      openBuiltinTools({ folders: [work] }),
    );
    const answer = await client.chat(3, 'What is in shot.png?');
    await client.end();
    const images = [{ type: 'image/png', width: 800, height: 600 }];
    const result = { kind: 'tool-result', result: { images, failed: false } };
    expect(client.model.asked[1]?.messages[2]?.parts).toMatchObject([result]);
    const chatId = (answer as { result: { chatId: string } }).result.chatId;

    const again = await connect([{ steps: [{ text: 'Red.' }] }], [], client.root);
    const opened = await again.ask(3, 'chats/open', { chatId });
    const { conversationId } = (opened as { result: { conversationId: string } }).result;
    await again.chat(4, 'Which colour?', conversationId);
    const [asked] = again.model.asked;
    expect(asked?.messages[2]?.parts).toMatchObject([result]);
    const [image] = imagesIn(asked?.messages ?? []);
    expect(await again.ask(5, 'chat/image', { conversationId, image: image?.id })).toMatchObject({
      result: { data: picture('shot').toString('base64') },
    });
    await again.end();
  });

  it('says that the provider refused the images, also when the chat is opened again', async () => {
    const refusal = new ModelError('invalid_request', 'no images here', 400);
    const client = await connect(
      [{ steps: [], fail: refusal }, { steps: [{ text: 'I have not seen it.' }] }],
      [],
    );
    const answer = await client.ask(3, 'chat/send', {
      conversationId: 'c1',
      text: 'Look',
      images: [{ data: picture('one').toString('base64') }],
    });
    await client.end();
    expect(answer).toMatchObject({ result: { stopReason: 'end', imagesRefused: true } });
    const chatId = (answer as { result: { chatId: string } }).result.chatId;

    const again = await connect([], [], client.root);
    const opened = await again.ask(3, 'chats/open', { chatId });
    await again.end();
    expect(opened).toMatchObject({
      result: {
        entries: [
          { kind: 'user' },
          { kind: 'reply' },
          { kind: 'notice', notice: 'images-refused' },
        ],
      },
    });
  });

  it('refuses a message with a file that is no image, and nothing is sent or saved', async () => {
    const client = await connect([], []);
    const answer = await client.ask(3, 'chat/send', {
      conversationId: 'c1',
      text: 'Look',
      images: [{ data: Buffer.from('<svg onload="x()"></svg>').toString('base64') }],
    });
    await client.end();

    expect(answer).toMatchObject({ error: { code: -32602 } });
    expect(client.model.asked).toEqual([]);
  });

  it('shows a corrected drawing in its place when the chat is opened again, and goes on from all of it', async () => {
    const block = (text: string) => `\`\`\`mermaid\n${text}\n\`\`\``;
    const replies = [
      { steps: [{ text: `The flow:\n\n${block('bad')}\n\nThat is all.` }] },
      { steps: [{ text: block('good $& one') }] },
    ];
    const client = await connect(replies, [], undefined, undefined, false, ['mermaid']);
    const answer = client.chat(3, 'Show me the flow.');
    await client.drawn(4, 0);
    await client.drawn(5, 1);
    const { chatId } = ((await answer) as { result: { chatId: string } }).result;
    await client.end();

    const again = await connect([{ steps: [{ text: 'Red now.' }] }], [], client.root);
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
    const saved = await savedChat(client.root);
    const asked = client.model.asked[2]?.messages ?? [];

    // The last request held every saved message but the reply to it.
    expect(saved.reading.messages.slice(0, -1)).toEqual(asked);
    expect(saved.reading.messages.at(-1)).toMatchObject({ role: 'assistant' });
    expect(saved.reading.display.map(({ kind }) => kind)).toEqual([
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
    const client = await connect([{ steps: [{ text: 'Hi.' }] }], [], await noFolder());

    expect(client.initialized).toMatchObject({
      result: { savedChats: { state: 'off', why: 'refused', reason: 'root-not-a-folder' } },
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
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], first.root);
    const listed = await client.ask(10, 'chats/list');
    const chatId = (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]?.chatId;
    const opened = await client.ask(11, 'chats/open', { chatId });
    const again = await client.ask(12, 'chats/open', { chatId });
    const sent = await client.chat(13, 'Sure?', 'c2');
    await client.end();
    const saved = await savedChat(client.root);

    expect(listed).toMatchObject({
      result: { chats: [{ chatId, title: 'What is in a.ts?' }] },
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
      connect(replies, [hook], again, undefined, true);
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
    const first = await connect([{ steps: [{ text: 'With pnpm.' }] }], [], undefined, rules);
    const told = await first.chat(3, 'How do I install?');
    await first.end();
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], first.root, rules);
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
      opened,
    );
    const told = await first.chat(3, 'What is in the web app?');
    await first.end();
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], first.root, opened);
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
  const longTask = async (meanwhile?: (root: string) => Promise<void>) => {
    let root = '';
    const long: Tool = {
      ...reading,
      run: async () => {
        await meanwhile?.(root);
        return { content: 'x'.repeat(20_000) };
      },
    };
    const replies: ScriptedReply[] = [
      { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
      { steps: [], fail: new ModelError('context_overflow', 'too long') },
      { steps: [{ text: 'The note.' }] },
      { steps: [{ text: 'Done.' }], usage: { inputTokens: 40, outputTokens: 2 } },
      { steps: [{ text: 'Yes.' }], usage: { inputTokens: 50, outputTokens: 2 } },
    ];
    const client = await connect(replies, [long]);
    root = client.root;
    return { client, long };
  };

  it('goes on from the note in the middle of a task and after a restart, and shows the whole chat', async () => {
    const { client: first, long } = await longTask();
    const told = await first.chat(3, 'Call me Kim, and fix a.ts.');
    await first.chat(4, 'Sure?');
    await first.end();
    const client = await connect([{ steps: [{ text: 'Kim.' }] }], [long], first.root);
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

  it('tells what was done the same after a second note, whether or not the chat was opened again between', async () => {
    const tasks = [
      { command: 'npm test', path: 'a.ts', how: 'edited' },
      { command: 'rm old.ts', path: 'old.ts', how: 'deleted' },
    ] as const;
    const replies = tasks.flatMap(({ command }): ScriptedReply[] => [
      { steps: [{ tool: 'run_command', input: { command } }] },
      { steps: [], fail: new ModelError('context_overflow', 'too long') },
      { steps: [{ text: 'The note.' }] },
      { steps: [{ text: 'Done.' }] },
    ]);
    const command: Tool = {
      ...reading,
      definition: { ...reading.definition, name: 'run_command' },
      run: ({ command: line }) =>
        Promise.resolve({
          content: `Exit code 1.\n${'x'.repeat(40_000)}`,
          failed: true,
          changed: { files: tasks.filter((task) => task.command === line) },
        }),
    };
    const whole = await connect(replies, [command]);
    await whole.chat(3, 'First.');
    await whole.chat(4, 'Second.');
    await whole.end();
    const first = await connect(replies.slice(0, 4), [command]);
    await first.chat(3, 'First.');
    await first.end();
    const opened = await connect(replies.slice(4), [command], first.root);
    const chatId = (await savedChat(first.root)).name;
    await opened.ask(11, 'chats/open', { chatId });
    await opened.chat(12, 'Second.', 'c2');
    await opened.end();

    /** What stands between the note and the latest messages in the last request. */
    const record = ({ model }: typeof whole): string | undefined => {
      const part = model.asked.at(-1)?.messages[0]?.parts.at(-1);
      return part?.kind === 'text'
        ? part.text.split('</handover>\n\n')[1]?.split('\n\n')[0]
        : undefined;
    };
    expect(record(opened)).toBe(record(whole));
    expect(record(opened)?.split('\n').slice(1)).toEqual([
      '{"file":"a.ts","happened":["edited"]}',
      '{"file":"old.ts","happened":["deleted"]}',
      '{"command":"npm test","ended":"exit code 1"}',
      '{"command":"rm old.ts","ended":"exit code 1"}',
    ]);
  });

  it('tells of a command in the background that it still runs, as the tools of the conversation know it', async () => {
    const serving: Tool = {
      ...reading,
      definition: { ...reading.definition, name: 'run_command' },
      run: () =>
        Promise.resolve({
          content: `Started. It keeps running as command 1: ${'x'.repeat(20_000)}`,
        }),
    };
    const input = { command: 'npm run dev', in_background: true };
    const client = await connect(
      [
        { steps: [{ tool: 'run_command', input }] },
        { steps: [], fail: new ModelError('context_overflow', 'too long') },
        { steps: [{ text: 'The note.' }] },
        { steps: [{ text: 'Done.' }] },
      ],
      [serving],
      undefined,
      () =>
        Promise.resolve({
          names: ['run_command'],
          forConversation: () => ({ tools: [serving], running: () => new Set(['command 1']) }),
        }),
    );
    await client.chat(3, 'Start it.');
    await client.end();

    const part = client.model.asked[3]?.messages[0]?.parts[0];
    expect(part?.kind === 'text' ? part.text.split('\n') : []).toContain(
      '{"command":"npm run dev","in_background":"command 1","still_runs":true}',
    );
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

  /** Goes on in the one chat of a folder from another window, as a person who was told and goes ahead. */
  const goOnElsewhere = async (root: string): Promise<void> => {
    const chat = await savedChat(root);
    const taken = await new ChatLocks().take(chat.group, chat.name, { evenHeld: true });
    const open = chat.state.openTurn;
    const added = await chat.append([
      ...(open === undefined
        ? []
        : [
            [
              'turn-end',
              turnEndBody({ turn: open, outcome: 'interrupted', why: 'core-stopped' }),
            ] as const,
          ]),
      [
        'turn-start',
        turnStartBody({
          turn: chat.state.turns,
          user: 'Mine now.',
          request: { adapter: 'given', builder: 1 },
        }),
      ],
    ]);
    expect([taken.outcome, added.outcome]).toEqual(['done', 'done']);
  };

  it('stops in a chat another window went on with, and writes nothing more into it', async () => {
    const { client } = await longTask(goOnElsewhere);
    const answer = await client.chat(3, 'Fix a.ts.');
    const next = await client.chat(4, 'And b.ts.');
    await client.end();
    const saved = await connect([], [], client.root);
    const opened = await saved.ask(10, 'chats/open', { chatId: chatIn(answer) });
    await saved.end();

    expect(answer).toMatchObject({ result: { stopReason: 'cancelled', notSaved: 'taken' } });
    // The next message is not taken into what is no longer the chat.
    expect(next).toMatchObject({ error: { code: -32017 } });
    expect(opened).toMatchObject({
      result: {
        elsewhere: true,
        entries: [
          { kind: 'user', text: 'Fix a.ts.' },
          { kind: 'notice', notice: 'interrupted' },
          { kind: 'user', text: 'Mine now.' },
          { kind: 'notice', notice: 'open' },
        ],
      },
    });
  });

  const chatIn = (answer: Message): string =>
    (answer as unknown as { result: { chatId: string } }).result.chatId;

  it('asks the model nothing when another window answers in the chat, and opens it again as it is', async () => {
    const client = await connect([{ steps: [{ text: 'Hi.' }] }, { steps: [{ text: 'Yes.' }] }], []);
    const chatId = chatIn(await client.chat(3, 'Hello'));
    await goOnElsewhere(client.root);
    const refused = await client.chat(4, 'Still there?');
    const asked = client.model.asked.length;
    const opened = await client.ask(5, 'chats/open', { chatId });
    // The person was told that another window answers, and goes ahead.
    const sent = await client.chat(6, 'Still there?', 'c2');
    await client.end();

    expect(refused).toMatchObject({ error: { code: -32017 } });
    expect(asked).toBe(1);
    expect(opened).toMatchObject({ result: { conversationId: 'c2', elsewhere: true } });
    expect(sent).toMatchObject({ result: { stopReason: 'end', chatId } });
    expect(
      (await savedChat(client.root)).reading.turns.map(({ start, end }) => [
        start.user,
        end?.outcome,
      ]),
    ).toEqual([
      ['Hello', 'reply'],
      ['Mine now.', 'interrupted'],
      ['Still there?', 'reply'],
    ]);
  });

  it('tells when commands left running end, as another window went on with the chat', async () => {
    for (const ran of [true, false]) {
      const client = await connect([{ steps: [{ text: 'Hi.' }] }], [], undefined, () =>
        Promise.resolve({
          names: [],
          forConversation: () => ({ tools: [], end: () => Promise.resolve(ran) }),
        }),
      );
      await client.chat(3, 'Hello');
      await goOnElsewhere(client.root);
      const refused = await client.chat(4, 'Still there?');
      await client.end();

      const { error } = refused as unknown as { error: { code: number; data?: unknown } };
      expect([error.code, error.data]).toEqual([-32017, ran ? { stopped: true } : undefined]);
    }
  });

  it('opens a chat after a crash in the middle of a write, says so, and goes on in it', async () => {
    const first = await connect([{ steps: [{ text: 'Hi.' }] }], []);
    const chatId = chatIn(await first.chat(3, 'Hello'));
    await first.end();
    const { group } = await savedChat(first.root);
    await appendFile(
      join(first.root, 'chats', group.name, `${chatId}.jsonl`),
      '{"seq":4,"t":"turn-start","body":{"turn":1,"us',
    );
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], first.root);
    const opened = await client.ask(10, 'chats/open', { chatId });
    const sent = await client.chat(11, 'Still there?', 'c2');
    await client.end();

    expect((opened as unknown as { result: { entries: unknown[] } }).result.entries.at(-1)).toEqual(
      { kind: 'notice', notice: 'last-damaged' },
    );
    expect(sent).toMatchObject({ result: { stopReason: 'end', chatId } });
    expect((await savedChat(first.root)).reading.turns).toHaveLength(2);
  });

  it('opens a chat a newer iCode went on with for reading, and writes nothing into it', async () => {
    const first = await connect([{ steps: [{ text: 'Hi.' }] }], []);
    const chatId = chatIn(await first.chat(3, 'Hello'));
    await first.end();
    const { group, state } = await savedChat(first.root);
    const file = join(first.root, 'chats', group.name, `${chatId}.jsonl`);
    const later = { seq: state.next, t: 'later-kind' as JournalKind, body: {} };
    await appendFile(file, encodeLine(later, state.sum).bytes);
    const held = await readFile(file);
    const client = await connect([{ steps: [{ text: 'Yes.' }] }], [], first.root);
    const opened = await client.ask(10, 'chats/open', { chatId });
    const sent = await client.chat(11, 'Still there?', 'c2');
    await client.end();

    expect(opened).toMatchObject({
      result: {
        entries: [{ kind: 'user' }, { kind: 'reply' }, { kind: 'notice', notice: 'newer' }],
        saving: { state: 'stopped', why: 'newer' },
      },
    });
    expect(sent).toMatchObject({ result: { stopReason: 'end', notSaved: 'newer' } });
    expect(await readFile(file)).toEqual(held);
  });

  it('opens no chat of a newer iCode, and leaves an empty file out of the list', async () => {
    const client = await connect([{ steps: [{ text: 'Hi.' }] }], []);
    const chatId = chatIn(await client.chat(3, 'Hello'));
    const { group } = await savedChat(client.root);
    const folder = join(client.root, 'chats', group.name);
    const newer = encodeLine({ seq: 0, t: 'header', body: { format: 2 } }, '');
    await writeFile(join(folder, '2030-01-02-0304-aaaa.jsonl'), newer.bytes);
    await writeFile(join(folder, '2030-01-02-0304-bbbb.jsonl'), '');
    const listed = await client.ask(4, 'chats/list');
    const ofNewer = await client.ask(5, 'chats/open', { chatId: '2030-01-02-0304-aaaa' });
    const empty = await client.ask(6, 'chats/open', { chatId: '2030-01-02-0304-bbbb' });
    await client.end();

    expect(
      (listed as unknown as { result: { chats: { chatId: string }[] } }).result.chats
        .map((chat) => chat.chatId)
        .sort(),
    ).toEqual(['2030-01-02-0304-aaaa', chatId].sort());
    expect(ofNewer).toMatchObject({ error: { code: -32013, data: { why: 'newer' } } });
    expect(empty).toMatchObject({ error: { code: -32013, data: { why: 'damaged' } } });
  });

  it('deletes a saved chat, and not one another window answers in', async () => {
    const client = await connect([{ steps: [{ text: 'Hi.' }] }], []);
    const chatId = chatIn(await client.chat(3, 'Hello'));
    const { group } = await savedChat(client.root);
    const other = await new ChatLocks().take(group, chatId);
    const held = await client.ask(4, 'chats/delete', { chatId });
    if (other.outcome === 'done') {
      other.value.letGo();
    }
    const deleted = await client.ask(6, 'chats/delete', { chatId });
    const after = await client.ask(7, 'chats/list');
    const gone = await client.chat(8, 'Still there?');
    const reopened = await client.ask(9, 'chats/open', { chatId });
    await client.end();

    expect(held).toMatchObject({ error: { code: -32013, data: { why: 'held' } } });
    expect(deleted).toMatchObject({ result: {} });
    expect(after).toMatchObject({ result: { chats: [] } });
    // The conversation ended with its chat.
    expect(gone).toMatchObject({ error: { code: -32006 } });
    expect(reopened).toMatchObject({ error: { code: -32013, data: { why: 'missing' } } });
  });

  /** A window with no folder open, on the storage of an earlier one when that is given. */
  const withoutFolder = (replies: readonly ScriptedReply[], root?: string) =>
    connect(replies, [], root, undefined, false, [], []);
  const listedIn = async (client: Awaited<ReturnType<typeof connect>>, id: number) =>
    ((await client.ask(id, 'chats/list')) as unknown as { result: { chats: object[] } }).result
      .chats;
  /** The files of the chats held with no folder open. */
  const filesWithoutFolder = (root: string) => readdir(join(root, 'chats', 'no-folder'));

  it('saves a chat held with no folder open, and lists, opens and deletes it in such a window', async () => {
    const first = await withoutFolder([{ steps: [{ text: 'Hi.' }] }]);
    const chatId = chatIn(await first.chat(3, 'Hello'));
    await first.end();
    const next = await withoutFolder([{ steps: [{ text: 'Yes.' }] }], first.root);
    const listed = await listedIn(next, 10);
    const opened = await next.ask(11, 'chats/open', { chatId });
    const sent = await next.chat(12, 'Still there?', 'c2');
    const files = await filesWithoutFolder(first.root);
    const deleted = await next.ask(13, 'chats/delete', { chatId });
    await next.end();

    expect(listed).toMatchObject([{ chatId, title: 'Hello' }]);
    expect(opened).toMatchObject({
      result: { entries: [{ kind: 'user', text: 'Hello' }, { kind: 'reply' }] },
    });
    expect(sent).toMatchObject({ result: { stopReason: 'end', chatId } });
    expect(files).toEqual([`${chatId}.jsonl`]);
    expect(deleted).toMatchObject({ result: {} });
    expect(await filesWithoutFolder(first.root)).toEqual([]);
  });

  it('keeps the chats held with no folder open and those of a project out of each other', async () => {
    const without = await withoutFolder([{ steps: [{ text: 'Hi.' }] }]);
    const project = await connect([{ steps: [{ text: 'Hi.' }] }], [], without.root);
    const ofNone = chatIn(await without.chat(3, 'Of no folder'));
    const ofProject = chatIn(await project.chat(3, 'Of the project'));
    const lists = [await listedIn(without, 4), await listedIn(project, 4)];
    // Not even by its name does one window reach a chat of the other.
    const opened = [
      await without.ask(5, 'chats/open', { chatId: ofProject }),
      await project.ask(5, 'chats/open', { chatId: ofNone }),
    ];
    await without.ask(6, 'chats/delete', { chatId: ofProject });
    await project.ask(6, 'chats/delete', { chatId: ofNone });
    await without.end();
    await project.end();

    expect(lists).toMatchObject([[{ chatId: ofNone }], [{ chatId: ofProject }]]);
    for (const answer of opened) {
      expect(answer).toMatchObject({ error: { data: { why: 'missing' } } });
    }
    expect(await filesWithoutFolder(without.root)).toEqual([`${ofNone}.jsonl`]);
    expect((await savedChat(without.root)).name).toBe(ofProject);
  });

  it('lets two windows with no folder open share the chats, and loses no reply when both write in one', async () => {
    const hi = { steps: [{ text: 'Hi.' }] };
    const one = await withoutFolder([hi, hi]);
    const other = await withoutFolder([hi, hi], one.root);
    // Each begins a chat in the same moment: two chats, listed in both windows.
    const [mine, theirs] = (
      await Promise.all([one.chat(3, 'First of one'), other.chat(3, 'First of the other')])
    ).map(chatIn) as [string, string];
    const ids = async (client: typeof one) =>
      (await listedIn(client, 4)).map((chat) => (chat as { chatId: string }).chatId).sort();
    expect(await ids(one)).toEqual([mine, theirs].sort());
    expect(await ids(other)).toEqual([mine, theirs].sort());

    // Both go on in the same chat in the same moment.
    await other.ask(5, 'chats/open', { chatId: mine });
    const answers = await Promise.all([
      one.chat(6, 'Next of one'),
      other.chat(6, 'Next of the other', 'c2'),
    ]);
    await one.end();
    await other.end();
    const group = await openChatGroup(one.root, []);
    const read = await ChatFile.open(group, mine);
    if (read.outcome !== 'done') {
      throw new Error(`expected a saved chat, got ${read.outcome}`);
    }
    const replied = read.value.reading.turns
      .filter(({ end }) => end?.outcome === 'reply')
      .map(({ start }) => start.user);

    expect(read.value.damage).toBeUndefined();
    // Either window can come first, and the other is told that the chat was
    // taken. What was answered as saved is there, whichever that is.
    const saved = ['Next of one', 'Next of the other'].filter((_, index) => {
      const answer = answers[index] as { result?: { notSaved?: string }; error?: object };
      if (answer.error !== undefined) {
        expect(answer).toMatchObject({ error: { code: -32017 } });
        return false;
      }
      expect([undefined, 'taken']).toContain(answer.result?.notSaved);
      return answer.result?.notSaved === undefined;
    });
    expect(replied).toEqual(expect.arrayContaining(['First of one', ...saved]));
    expect((await filesWithoutFolder(one.root)).filter((name) => name.endsWith('.lock'))).toEqual(
      [],
    );
  });
});
