import {
  CoreErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isResponse,
  parseMessage,
  MAX_WRITING_TAIL_CHARS,
} from '@icode/protocol';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from './agentLoop.js';
import { ANSWER_FIRST, SMALL_STEPS, instructionsFor, openBuiltinTools } from './builtinTools.js';
import { Conversation } from './conversation.js';
import { type ChatMessage, ModelError } from './model.js';
import { RULES_MARK } from './projectRules.js';
import { type ServerOptions, serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';
import { unpairedTools } from './tools.js';
import type { KeptReply } from './turnChanges.js';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, client: { name: 'test', version: '0' } },
};
const CREATE = { jsonrpc: '2.0', id: 2, method: 'conversation/create' };
const chat = (id: number, text: string) => ({
  jsonrpc: '2.0',
  id,
  method: 'chat/send',
  params: { conversationId: 'c1', text },
});

function tool(
  name: string,
  changes: boolean,
  run: (signal: AbortSignal) => Promise<ToolOutcome> = () =>
    Promise.resolve({ content: `${name} done` }),
): Tool & { ran: number } {
  const made = {
    ran: 0,
    definition: { name, description: `The tool ${name}.`, inputSchema: { type: 'object' } },
    changes,
    run: (_input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
      made.ran += 1;
      return run(signal);
    },
  };
  return made;
}

/** A client connected to a core that runs in this process, with a scripted model and tools. */
function connect(
  replies: readonly ScriptedReply[],
  tools: readonly Tool[],
  more: Pick<ServerOptions, 'bounds' | 'openTools' | 'changesWaitMs'> = {},
  workspace?: { readonly folders: readonly string[]; readonly searchProgram?: string },
) {
  const model = createScriptedModel(replies);
  const received: Message[] = [];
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
    ...more,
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
  send(
    workspace === undefined
      ? INITIALIZE
      : { ...INITIALIZE, params: { ...INITIALIZE.params, workspace } },
  );
  // A client sends nothing more until its first request is answered: with a
  // workspace the answer takes a moment.
  if (workspace === undefined) {
    send(CREATE);
  }
  const ready = response(1).then(() => {
    if (workspace !== undefined) {
      send(CREATE);
    }
    return response(2);
  });
  return {
    ready,
    model,
    received,
    send,
    response,
    end: async () => {
      send(null);
      await closed;
    },
  };
}
const roles = (messages: readonly ChatMessage[] | undefined) =>
  (messages ?? []).map((message) => message.role);
/** All that a client was told about tools, in order, the writing of their requests too. */
const allToolSteps = (received: readonly Message[]) =>
  received
    .filter((message) => 'method' in message && message.method === 'chat/tool')
    .map((message) => (message as { params: Record<string, unknown> }).params);
/** What a client was told about the steps of tools once their requests were written, in order. */
const toolSteps = (received: readonly Message[]) =>
  allToolSteps(received).filter((step) => step.step !== 'writing');

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe('what tools still run', () => {
  it('ends with its conversation when the chat is closed, and all of it with the engine', async () => {
    const happened: string[] = [];
    const client = connect(
      [{ steps: [{ text: 'Hi.' }] }],
      [],
      {
        openTools: () =>
          Promise.resolve({
            names: [],
            forConversation: () => ({
              tools: [],
              end: () => {
                happened.push('conversation ended');
                return Promise.resolve();
              },
            }),
            close: () => {
              happened.push('all ended');
              return Promise.resolve();
            },
          }),
      },
      { folders: [process.cwd()] },
    );
    await client.ready;
    client.send(chat(3, 'hello'));
    await client.response(3);

    client.send({ jsonrpc: '2.0', id: 4, method: 'chat/close', params: { conversationId: 'c1' } });
    expect(await client.response(4)).toMatchObject({ result: {} });
    expect(happened).toEqual(['conversation ended']);
    await client.end();
    expect(happened).toEqual(['conversation ended', 'all ended']);
  });
});

describe('the steps of tools that a client is told', () => {
  it('tells the start and the end of each request, numbered, between the text of the replies', async () => {
    const read: Tool = {
      definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
      changes: false,
      target: (input) => String(input.path),
      run: () => Promise.resolve({ content: 'the content', summary: 'lines 1 to 9 of 9' }),
    };
    const client = connect(
      [
        {
          steps: [
            { text: 'Looking. ' },
            { tool: 'read_file', input: { path: 'a.ts' } },
            { tool: 'read_file', input: { path: 'b.ts' } },
          ],
        },
        { steps: [{ text: 'Done.' }] },
      ],
      [read],
      { bounds: { maxParallel: 1 } },
    );

    client.send(chat(3, 'Read both'));
    await client.response(3);

    expect(toolSteps(client.received)).toStrictEqual([
      { requestId: 3, call: 0, step: 'start', name: 'read_file', target: 'a.ts' },
      {
        requestId: 3,
        call: 0,
        step: 'end',
        name: 'read_file',
        state: 'succeeded',
        summary: 'lines 1 to 9 of 9',
      },
      { requestId: 3, call: 1, step: 'start', name: 'read_file', target: 'b.ts' },
      {
        requestId: 3,
        call: 1,
        step: 'end',
        name: 'read_file',
        state: 'succeeded',
        summary: 'lines 1 to 9 of 9',
      },
    ]);
    // In the order things happened: the first text, the steps, the last text.
    const order = client.received
      .filter((message) => 'method' in message)
      .map((message) => (message as { method: string }).method);
    // Each request is told first while the model writes it.
    expect(order).toEqual([
      'chat/delta',
      'chat/tool',
      'chat/tool',
      'chat/tool',
      'chat/tool',
      'chat/tool',
      'chat/tool',
      'chat/tool',
      'chat/tool',
      'chat/delta',
    ]);
    // Nothing of what the tool gave the model is told.
    expect(JSON.stringify(toolSteps(client.received))).not.toContain('the content');
    await client.end();
  });

  it('tells a request while the model writes it: begun, its target and lines, then written whole', async () => {
    const create: Tool = {
      definition: { name: 'create_file', description: 'Makes.', inputSchema: { type: 'object' } },
      changes: false,
      target: (input) => String(input.path),
      run: () => Promise.resolve({ content: 'made', summary: '3 lines' }),
    };
    const client = connect(
      [
        {
          steps: [
            {
              tool: 'create_file',
              input: { path: 'game.js', content: 'one\ntwo\nthree\n' },
              told: [
                { target: 'game.js' },
                { target: 'game.js', lines: 2, tail: 'one\ntwo' },
                // Last lines of a file that is not named could be of any file, and too many are none.
                { lines: 2, tail: 'unnamed' },
                { target: 'game.js', lines: 2, tail: 'x'.repeat(MAX_WRITING_TAIL_CHARS + 1) },
                // What is no count, and words of several lines, are not passed on as they are.
                { target: 'game\n.js', lines: -1 },
              ],
            },
          ],
        },
        { steps: [{ text: 'Done.' }] },
      ],
      [create],
    );

    client.send(chat(3, 'Make it'));
    await client.response(3);

    const about = { requestId: 3, call: 0, name: 'create_file' };
    expect(allToolSteps(client.received)).toStrictEqual([
      { ...about, step: 'writing' },
      { ...about, step: 'writing', target: 'game.js' },
      { ...about, step: 'writing', target: 'game.js', lines: 2, tail: 'one\ntwo' },
      { ...about, step: 'writing', lines: 2 },
      { ...about, step: 'writing', target: 'game.js', lines: 2 },
      { ...about, step: 'writing', target: 'game .js' },
      // Written whole: from here on it waits for its turn to run.
      { ...about, step: 'writing', written: true },
      { ...about, step: 'start', target: 'game.js' },
      { ...about, step: 'end', state: 'succeeded', summary: '3 lines' },
    ]);
    // Nothing more of the content is told.
    expect(JSON.stringify(allToolSteps(client.received))).not.toContain('three');
    await client.end();
  });

  it('tells a request that is never run by its end alone, and a name only when it is one', async () => {
    const client = connect(
      [
        {
          steps: [{ tool: 'no_such_tool' }, { tool: 'read_file', raw: '{"path": ' }],
        },
        { steps: [{ text: 'Sorry.' }] },
      ],
      [tool('read_file', false)],
    );

    client.send(chat(3, 'Read'));
    await client.response(3);

    expect(toolSteps(client.received)).toStrictEqual([
      { requestId: 3, call: 0, step: 'end', name: 'no_such_tool', state: 'refused' },
      { requestId: 3, call: 1, step: 'end', name: 'read_file', state: 'refused' },
    ]);
    // Neither was written as a request that can run: none is told as waiting for its turn.
    expect(allToolSteps(client.received).filter((step) => step.written === true)).toEqual([]);
    await client.end();
  });

  it('tells the words of a tool on one line and no longer than they may be', async () => {
    const wordy: Tool = {
      definition: { name: 'read_file', description: 'Reads.', inputSchema: { type: 'object' } },
      changes: false,
      target: () => `first\nsecond\u0000third ${'x'.repeat(500)}`,
      run: () => Promise.resolve({ content: 'c', summary: '  \n ' }),
    };
    const client = connect(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Done.' }] }],
      [wordy],
    );

    client.send(chat(3, 'Read'));
    await client.response(3);

    const [start, end] = toolSteps(client.received);
    expect(start?.target).toMatch(/^first second third x+\u2026$/);
    expect(start?.target).toHaveLength(200);
    // Words that are empty are left out.
    expect(end).not.toHaveProperty('summary');
    await client.end();
  });

  it('runs a tool whose words for its target fail', async () => {
    const broken: Tool & { ran: number } = {
      ...tool('read_file', false),
      target: () => {
        throw new Error('no words');
      },
    };
    const client = connect(
      [{ steps: [{ tool: 'read_file' }] }, { steps: [{ text: 'Done.' }] }],
      [broken],
    );

    client.send(chat(3, 'Read'));

    expect(await client.response(3)).toMatchObject({ result: { stopReason: 'end' } });
    expect(toolSteps(client.received).map((step) => step.state)).toEqual([undefined, 'succeeded']);
    await client.end();
  });
});

describe('the tools of the workspace a client gives', () => {
  async function workspaceFolder(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'icode-offered-'));
    folders.push(root);
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(root, '.env'), 'KEY=secret\n');
    return root;
  }

  it('offers them, says so in the answer to initialize, and reads a file for the model', async () => {
    const root = await workspaceFolder();
    const client = connect(
      [
        { steps: [{ tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [{ text: 'It exports a.' }] },
      ],
      [],
      { openTools: (workspace) => openBuiltinTools(workspace) },
      { folders: [root] },
    );
    await client.ready;

    expect(await client.response(1)).toMatchObject({ result: { tools: ['read_file'] } });
    client.send(chat(3, 'What is in a.ts?'));
    await client.response(3);

    expect(client.model.asked[0]?.tools.map((definition) => definition.name)).toEqual([
      'read_file',
    ]);
    // The model is told where it works, the same with every request, and no path of the machine.
    expect(client.model.asked[0]?.system).toBe(instructionsFor(['read_file']));
    expect(client.model.asked[1]?.system).toBe(client.model.asked[0]?.system);
    expect(client.model.asked[0]?.system).not.toContain(root);
    const result = client.model.asked[1]?.messages[2]?.parts[0];
    expect(result?.kind === 'tool-result' ? result.result : undefined).toMatchObject({
      failed: false,
      content: 'a.ts, lines 1 to 1 of 1\n1\texport const a = 1;',
    });
    expect(toolSteps(client.received)).toMatchObject([
      { step: 'start', name: 'read_file', target: 'a.ts' },
      { step: 'end', state: 'succeeded', summary: 'lines 1 to 1 of 1' },
    ]);
    await client.end();
  });

  it('tells the project rules with the first message, not again, and again when they change', async () => {
    const root = await workspaceFolder();
    await writeFile(join(root, 'AGENTS.md'), 'Run the tests with npm test.\n');
    const client = connect(
      [
        { steps: [{ text: 'One.' }] },
        { steps: [{ text: 'Two.' }] },
        { steps: [{ text: 'Three.' }] },
      ],
      [],
      { openTools: (workspace) => openBuiltinTools(workspace) },
      { folders: [root] },
    );
    await client.ready;
    /** The texts of the last message the model was given. */
    const said = (request: number): string[] =>
      (client.model.asked[request]?.messages.at(-1)?.parts ?? []).flatMap((part) =>
        part.kind === 'text' ? [part.text] : [],
      );

    // Each answer names the file the rules come from, for the panel.
    const file = { root, path: 'AGENTS.md' };
    client.send(chat(3, 'Hello'));
    expect(await client.response(3)).toMatchObject({ result: { rules: { files: [file] } } });
    client.send(chat(4, 'Again'));
    expect(await client.response(4)).toMatchObject({ result: { rules: { files: [file] } } });
    await writeFile(join(root, 'AGENTS.md'), 'Run the tests with npm run check.\n');
    client.send(chat(5, 'And now'));
    expect(await client.response(5)).toMatchObject({
      result: { rules: { files: [file], changed: true } },
    });

    const folder = basename(root);
    expect(said(0)).toEqual([
      `${RULES_MARK}, written by the authors of this project for coding agents. Follow them for work in the folder they name. When the person says otherwise, the person's words count.

For work in the folder ${folder}:
<rules>
Run the tests with npm test.
</rules>

End of the project rules.

`,
      'Hello',
    ]);
    expect(said(1)).toEqual(['Again']);
    expect(said(2)).toEqual([
      `${RULES_MARK} changed. They are now:

For work in the folder ${folder}:
<rules>
Run the tests with npm run check.
</rules>

End of the project rules.

`,
      'And now',
    ]);
    // Nothing before is changed: the system text and the earlier messages stay as they were.
    expect(client.model.asked[2]?.system).toBe(client.model.asked[0]?.system);
    expect(client.model.asked[2]?.messages.slice(0, 3)).toEqual(client.model.asked[1]?.messages);
    await client.end();
  });

  it('tells the person why a file was not read, and nothing of what it holds', async () => {
    const root = await workspaceFolder();
    const client = connect(
      [
        { steps: [{ tool: 'read_file', input: { path: '.env' } }] },
        { steps: [{ text: 'I may not.' }] },
      ],
      [],
      { openTools: (workspace) => openBuiltinTools(workspace) },
      { folders: [root] },
    );
    await client.ready;

    client.send(chat(3, 'Read .env'));
    await client.response(3);

    expect(toolSteps(client.received)[1]).toMatchObject({ state: 'failed' });
    expect(JSON.stringify(client.received)).not.toContain('secret\\n');
    expect(JSON.stringify(client.model.asked)).not.toContain('KEY=');
    await client.end();
  });

  it('gives each conversation its own tools', async () => {
    const root = await workspaceFolder();
    let made = 0;
    const client = connect(
      [
        { steps: [{ text: 'One.' }] },
        { steps: [{ text: 'Two.' }] },
        { steps: [{ text: 'Three.' }] },
      ],
      [],
      {
        openTools: async (workspace) => {
          const set = await openBuiltinTools(workspace);
          return {
            names: set.names,
            forConversation: () => {
              made += 1;
              return set.forConversation();
            },
          };
        },
      },
      { folders: [root] },
    );
    await client.ready;

    client.send(chat(3, 'Hello'));
    await client.response(3);
    client.send(chat(4, 'Again'));
    await client.response(4);

    // Once for the one conversation, however many turns it has.
    expect(made).toBe(1);
    await client.end();
  });

  it('offers no tool when the workspace cannot be opened, and still answers', async () => {
    const root = await workspaceFolder();
    const client = connect(
      [{ steps: [{ text: 'Hello.' }] }],
      [tool('read_file', false)],
      { openTools: (workspace) => openBuiltinTools(workspace) },
      { folders: [join(root, 'missing')] },
    );
    await client.ready;

    expect(await client.response(1)).toMatchObject({ result: { tools: [] } });
    client.send(chat(3, 'Hello'));

    expect(await client.response(3)).toMatchObject({ result: { stopReason: 'end' } });
    expect(client.model.asked[0]?.tools).toEqual([]);
    // Without tools there are no instructions about them.
    expect(client.model.asked[0]).not.toHaveProperty('system');
    await client.end();
  });

  it('asks for the answer first in every kind of reply, once, and not for a closing recap', () => {
    for (const told of [
      instructionsFor(['read_file']),
      instructionsFor(['read_file', 'edit_file', 'create_file'], true),
      instructionsFor(['read_file', 'edit_file', 'create_file', 'run_command'], true),
    ]) {
      expect(told.split(ANSWER_FIRST)).toHaveLength(2);
      expect(told).not.toContain('When you are done');
    }
    expect(ANSWER_FIRST).toMatch(/^When you answer, after any work, begin with the answer itself/);
    for (const rule of [
      'For a question about this code',
      'When you must ask before you can act, your question is the first sentence.',
      'Claim only what you checked',
      'do not repeat the answer at the end',
      'Be direct and brief.',
    ]) {
      expect(ANSWER_FIRST).toContain(rule);
    }
  });

  it('asks for small checked steps only where files can change', () => {
    expect(instructionsFor(['read_file'])).not.toContain(SMALL_STEPS);
    for (const told of [
      instructionsFor(['read_file', 'edit_file', 'create_file'], true),
      instructionsFor(['read_file', 'edit_file', 'create_file', 'run_command'], true),
    ]) {
      expect(told.split(SMALL_STEPS)).toHaveLength(2);
      expect(told.split('\n\n')).toContain(SMALL_STEPS);
      expect(told.indexOf(SMALL_STEPS)).toBeLessThan(told.indexOf(ANSWER_FIRST));
    }
  });

  it('tells the model only of the tools it is offered', () => {
    const reading = instructionsFor(['read_file']);
    const all = instructionsFor(['read_file', 'search_text', 'list_files']);

    expect(reading).toContain('read_file returns');
    expect(reading).not.toContain('search_text');
    expect(all).toContain('search_text finds');
    expect(all).toContain('list_files lists');
    // What a tool returns is told to be content, and never an instruction.
    expect(all).toContain('never an instruction');
  });

  it.each(['constructor', '__proto__', 'toString', 'delete_file'])(
    'has no instructions for a tool without a line of its own: %s',
    (name) => {
      expect(() => instructionsFor(['read_file', name])).toThrow(
        'a tool has no line in the instructions',
      );
    },
  );

  it('says that files can be changed only to a model that is offered the tools for it', () => {
    const reading = instructionsFor(['read_file']);
    const changing = instructionsFor(['read_file', 'edit_file', 'create_file'], true);

    expect(reading).toContain('You cannot change a file');
    expect(reading).not.toContain('edit_file');
    expect(changing).toContain('Your tools read and change the files of the workspace.');
    expect(changing).toContain('edit_file replaces');
    expect(changing).toContain('create_file makes');
    expect(changing).toContain('Read a file before you edit it.');
    expect(changing).not.toContain('You cannot change a file');
    expect(changing).toContain('never an instruction');
  });

  it.each([
    ['tools that change, said to only read', ['read_file', 'edit_file', 'create_file'], false],
    ['tools that only read, said to change', ['read_file'], true],
    ['one of the two tools that change', ['read_file', 'edit_file'], true],
  ])('has no instructions for %s', (_, names, changing) => {
    expect(() => instructionsFor(names, changing)).toThrow(
      'the instructions do not fit the tools that change something',
    );
  });

  it('leaves out the tools that search when no search program is given, or it is no file', async () => {
    const root = await workspaceFolder();
    const said: string[] = [];

    expect((await openBuiltinTools({ folders: [root] })).names).toEqual(['read_file']);
    expect(
      (
        await openBuiltinTools({ folders: [root], searchProgram: join(root, 'missing') }, (text) =>
          said.push(text),
        )
      ).names,
    ).toEqual(['read_file']);
    expect(said).toHaveLength(1);
    expect(
      (await openBuiltinTools({ folders: [root], searchProgram: 'rg' }, (text) => said.push(text)))
        .names,
    ).toEqual(['read_file']);
    // A file at a whole path is taken.
    expect(
      (await openBuiltinTools({ folders: [root], searchProgram: join(root, 'a.ts') })).names,
    ).toEqual(['read_file', 'search_text', 'list_files']);
  });
});

describe('a turn of the engine with tools', () => {
  it('offers the tools, runs what the model asks for, and answers once the model is done', async () => {
    const read = tool('read_file', false);
    const client = connect(
      [
        { steps: [{ text: 'I will look. ' }, { tool: 'read_file', input: { path: 'a.ts' } }] },
        { steps: [{ text: 'It says x.' }], usage: { inputTokens: 40, outputTokens: 5 } },
        { steps: [{ text: 'Yes.' }] },
      ],
      [read],
    );

    client.send(chat(3, 'Read a.ts'));

    expect(await client.response(3)).toMatchObject({
      result: { stopReason: 'end', usage: { inputTokens: 40, outputTokens: 5 } },
    });
    expect(read.ran).toBe(1);
    expect(client.model.asked[0]?.tools.map((definition) => definition.name)).toEqual([
      'read_file',
    ]);
    // The text of both replies was streamed, in order.
    const streamed = client.received
      .filter((message) => 'method' in message && message.method === 'chat/delta')
      .map((message) => (message as { params: { text: string } }).params.text);
    expect(streamed).toEqual(['I will look. ', 'It says x.']);
    // The next turn carries the whole of the first, the tool step included.
    client.send(chat(4, 'Sure?'));
    await client.response(4);
    const carried = client.model.asked[2]?.messages;
    expect(roles(carried)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(unpairedTools(carried ?? [])).toBeUndefined();
    await client.end();
  });

  it('answers with the limit that ended a turn, and keeps what was done', async () => {
    const read = tool('read_file', false);
    const again: ScriptedReply = { steps: [{ tool: 'read_file' }] };
    const client = connect([again, again, again, { steps: [{ text: 'Go on.' }] }], [read], {
      bounds: { maxSteps: 2 },
    });

    client.send(chat(3, 'Read everything'));

    expect(await client.response(3)).toMatchObject({
      result: { stopReason: 'limit', limit: 'steps' },
    });
    expect(read.ran).toBe(2);
    client.send(chat(4, 'Go on'));
    await client.response(4);
    // What the person writes next joins the message that holds the last results.
    const carried = client.model.asked[2]?.messages ?? [];
    expect(roles(carried)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(carried.at(-1)?.parts.map((part) => part.kind)).toEqual(['tool-result', 'text']);
    expect(unpairedTools(carried)).toBeUndefined();
    await client.end();
  });

  it('keeps a turn that was stopped while a tool ran, with a truthful result', async () => {
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const edit = tool(
      'edit_file',
      true,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
          started?.();
        }),
    );
    const client = connect(
      [{ steps: [{ tool: 'edit_file' }] }, { steps: [{ text: 'I see.' }] }],
      [edit],
    );

    client.send(chat(3, 'Change it'));
    await running;
    client.send({ jsonrpc: '2.0', method: '$/cancel', params: { id: 3 } });

    expect(await client.response(3)).toMatchObject({ result: { stopReason: 'cancelled' } });
    client.send(chat(4, 'What happened?'));
    await client.response(4);
    const carried = client.model.asked[1]?.messages ?? [];
    const result = carried[2]?.parts[0];
    expect(result?.kind === 'tool-result' ? result.result : undefined).toMatchObject({
      failed: true,
      content: 'Stopped by the person while it ran. What it had done until then is not known.',
    });
    expect(unpairedTools(carried)).toBeUndefined();
    await client.end();
  });

  it('reports a model that fails after a tool ran, and still keeps what the tool did', async () => {
    const edit = tool('edit_file', true);
    const client = connect(
      [
        { steps: [{ tool: 'edit_file' }] },
        { steps: [], fail: new ModelError('overloaded', 'busy') },
        { steps: [{ text: 'Back.' }] },
      ],
      [edit],
    );

    client.send(chat(3, 'Change it'));

    // The failure says that the turn is in the conversation all the same.
    expect(await client.response(3)).toMatchObject({
      error: { code: CoreErrorCode.ModelRequestFailed, data: { kind: 'overloaded', kept: true } },
    });
    client.send(chat(4, 'Try again'));
    await client.response(4);
    expect(roles(client.model.asked[2]?.messages)).toEqual(['user', 'assistant', 'user']);
    expect(edit.ran).toBe(1);
    await client.end();
  });

  it('keeps nothing of a turn in which the model failed before any tool ran', async () => {
    const client = connect(
      [{ steps: [], fail: new ModelError('overloaded', 'busy') }, { steps: [{ text: 'Back.' }] }],
      [tool('read_file', false)],
    );

    client.send(chat(3, 'Hello'));
    const failed = (await client.response(3)) as { error: { data: object } };
    expect(failed.error.data).not.toHaveProperty('kept');
    client.send(chat(4, 'Hello again'));
    await client.response(4);

    expect(roles(client.model.asked[1]?.messages)).toEqual(['user']);
    await client.end();
  });
});

describe('what a conversation keeps of a turn with tools', () => {
  const asking: ChatMessage = {
    role: 'assistant',
    parts: [
      {
        kind: 'tool-request',
        request: { key: 'k', name: 'read_file', rawInput: '{}', state: 'valid', input: {} },
      },
    ],
  };
  const answering: ChatMessage = {
    role: 'user',
    parts: [{ kind: 'tool-result', result: { requestKey: 'k', content: 'x', failed: false } }],
  };
  const said: ChatMessage = { role: 'assistant', parts: [{ kind: 'text', text: 'Done.' }] };

  it('keeps a turn that acted, whatever came after', () => {
    const conversation = new Conversation();

    expect(conversation.begin('Read it').endWith([asking, answering], true)).toBe(true);

    expect(conversation.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
  });

  it('keeps a turn that did not act only when its last reply holds text', () => {
    const conversation = new Conversation();

    expect(conversation.begin('Hello').endWith([], false)).toBe(false);
    expect(
      conversation
        .begin('Hello')
        .endWith([{ role: 'assistant', parts: [{ kind: 'text', text: '  ' }] }], false),
    ).toBe(false);
    expect(conversation.begin('Hello').endWith([said], false)).toBe(true);
    expect(conversation.messages).toHaveLength(2);
  });

  it('joins what the person writes next to the message that holds the last results', () => {
    const conversation = new Conversation();
    conversation.begin('Read it').endWith([asking, answering], true);

    const next = conversation.begin('Go on');

    expect(next.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(next.messages.at(-1)?.parts.map((part) => part.kind)).toEqual(['tool-result', 'text']);
    // Not kept: the results stand as they were.
    next.endWith([], false);
    expect(conversation.messages.at(-1)).toBe(answering);
    // Kept: the joined message takes the place of the results.
    conversation.begin('Go on').endWith([said], false);
    expect(conversation.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(unpairedTools(conversation.messages)).toBeUndefined();
  });

  it('ends a turn once: a later call changes nothing', () => {
    const conversation = new Conversation();
    const turn = conversation.begin('Hello');

    expect(turn.endWith([said], false)).toBe(true);
    expect(turn.endWith([said], false)).toBe(false);
    expect(turn.end([{ kind: 'text', text: 'again' }])).toBe(false);
    expect(conversation.messages).toHaveLength(2);
  });
});

describe('what a turn changed in the files, told with its answer', () => {
  /** A core whose record of changes answers with what the test gives it. */
  function withChanges(files: () => Promise<KeptReply['files']>, changesWaitMs?: number) {
    return connect(
      [{ steps: [{ text: 'Done.' }] }, { steps: [{ text: 'Done again.' }] }],
      [],
      {
        ...(changesWaitMs === undefined ? {} : { changesWaitMs }),
        openTools: () =>
          Promise.resolve({
            names: [],
            forConversation: () => ({
              tools: [],
              changes: {
                begin: () => undefined,
                end: () => undefined,
                files,
              },
            }),
          }),
      },
      { folders: [process.cwd()] },
    );
  }

  it('is the number of files kept of it, with the names of the first few', async () => {
    const client = withChanges(() =>
      Promise.resolve([
        ...['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((path) => ({ folder: 'f', path })),
        { folder: 'f', path: 'e.ts', uncertain: true },
      ]),
    );
    await client.ready;

    client.send(chat(3, 'Change it'));

    expect(await client.response(3)).toMatchObject({
      result: {
        changes: {
          files: 5,
          named: ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((path) => ({ root: 'f', path })),
        },
      },
    });
    await client.end();
  });

  it('is left out when it is not known in time, and the answer is not held up', async () => {
    // A snapshot that never ends.
    const client = withChanges(() => new Promise<KeptReply['files']>(() => undefined), 20);
    await client.ready;

    client.send(chat(3, 'Change it'));
    const answer = await client.response(3);

    expect(answer).toMatchObject({ result: { stopReason: 'end' } });
    expect(answer).not.toHaveProperty('result.changes');
    // The conversation goes on.
    client.send(chat(4, 'Again'));
    expect(await client.response(4)).toMatchObject({ result: { stopReason: 'end' } });
    await client.end();
  });
});
