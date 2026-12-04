import {
  CoreErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from './agentLoop.js';
import { Conversation } from './conversation.js';
import { type ChatMessage, ModelError } from './model.js';
import { type ServerOptions, serve } from './server.js';
import { type ScriptedReply, createScriptedModel } from './testing/scriptedModel.js';
import { unpairedTools } from './tools.js';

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
  more: Pick<ServerOptions, 'bounds'> = {},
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
  send(INITIALIZE);
  send(CREATE);
  return {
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
