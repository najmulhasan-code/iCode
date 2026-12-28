import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicModel } from './anthropic.js';
import { type ChatMessage, type ModelEvent, ModelError, sourceOf, textMessage } from './model.js';
import {
  MAX_KEPT_TOOL_REQUESTS,
  MAX_TOOL_REQUESTS,
  type ToolDefinition,
  toolRequestsOf,
} from './tools.js';

const READ: ToolDefinition = {
  name: 'read_file',
  description: 'Returns lines of a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};
const LIST: ToolDefinition = {
  name: 'list_files',
  description: 'Names of files.',
  inputSchema: { type: 'object', properties: {} },
};
const QUESTION = textMessage('user', 'Read a.ts');

type Body = Record<string, unknown>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

/** A local server that stands in for the API and answers each request with the next list of events. */
async function standIn(replies: readonly (readonly Body[])[]) {
  const requests: Body[] = [];
  const server = createServer((request, response: ServerResponse) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      text += chunk;
    });
    request.on('end', () => {
      if (request.method === 'GET') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'x' } }),
        );
        return;
      }
      requests.push(JSON.parse(text) as Body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of replies[requests.length - 1] ?? []) {
        response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  );
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${String(port)}`;
  return {
    url,
    requests,
    model: createAnthropicModel({
      apiKey: 'test-key',
      model: 'claude-opus-5-5',
      baseURL: url,
      cache: false,
    }),
  };
}

const START: Body = {
  type: 'message_start',
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'model-a',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 1 },
  },
};
const text = (index: number, words: string): Body[] => [
  { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index, delta: { type: 'text_delta', text: words } },
  { type: 'content_block_stop', index },
];
/** A tool request whose input arrives in the given pieces. Without `stop` it is never ended. */
const tool = (
  index: number,
  id: string,
  name: string,
  pieces: readonly string[],
  stop = true,
): Body[] => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
  ...pieces.map((piece) => ({
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: piece },
  })),
  ...(stop ? [{ type: 'content_block_stop', index }] : []),
];
const ending = (reason: string): Body[] => [
  {
    type: 'message_delta',
    delta: { stop_reason: reason, stop_sequence: null },
    usage: { output_tokens: 9 },
  },
  { type: 'message_stop' },
];

async function ask(
  model: ReturnType<typeof createAnthropicModel>,
  messages: readonly ChatMessage[],
  tools: readonly ToolDefinition[] = [READ, LIST],
): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of model.stream({
    messages,
    signal: new AbortController().signal,
    tools,
  })) {
    events.push(event);
  }
  return events;
}
const partsOf = (events: readonly ModelEvent[]) => {
  const end = events.at(-1);
  return end?.type === 'end' ? (end.parts ?? []) : [];
};

describe('the Anthropic adapter and tools', () => {
  it('offers the tools in the order given, each with its name, description and schema', async () => {
    const api = await standIn([[START, ...text(0, 'Hello.'), ...ending('end_turn')]]);

    await ask(api.model, [QUESTION]);

    expect(api.requests[0]?.tools).toStrictEqual([
      {
        name: 'read_file',
        description: READ.description,
        input_schema: READ.inputSchema,
        eager_input_streaming: true,
      },
      {
        name: 'list_files',
        description: LIST.description,
        input_schema: LIST.inputSchema,
        eager_input_streaming: true,
      },
    ]);
  });

  it('offers no tools when none are given', async () => {
    const api = await standIn([[START, ...text(0, 'Hello.'), ...ending('end_turn')]]);

    await ask(api.model, [QUESTION], []);

    expect(api.requests[0]).not.toHaveProperty('tools');
  });

  it('assembles a tool request from its pieces, and waits for the result', async () => {
    const api = await standIn([
      [
        START,
        ...text(0, 'I will look.'),
        ...tool(1, 'toolu_1', 'read_file', ['{"pa', 'th":"a', '.ts"}']),
        ...ending('tool_use'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    const started = events.find((event) => event.type === 'tool' && event.step === 'start');
    expect(started).toMatchObject({ name: 'read_file' });
    const key = started?.type === 'tool' ? started.key : '';
    expect(events.map((event) => event.type)).toEqual(['text', 'tool', 'tool', 'tool', 'end']);
    // What the request works on is told once it is written, before its end.
    expect(events[2]).toStrictEqual({
      type: 'tool',
      key,
      step: 'input',
      name: 'read_file',
      target: 'a.ts',
    });
    expect(events[3]).toStrictEqual({ type: 'tool', key, step: 'end', state: 'valid' });
    expect(events[4]).toMatchObject({ type: 'end', reason: 'tool_use' });
    const parts = partsOf(events);
    expect(parts.map((part) => part.kind)).toEqual(['text', 'tool-request']);
    expect(toolRequestsOf(parts)).toStrictEqual([
      {
        key,
        providerId: 'toolu_1',
        name: 'read_file',
        rawInput: '{"path":"a.ts"}',
        state: 'valid',
        input: { path: 'a.ts' },
      },
    ]);
    // The provider's own block is kept, to go back unchanged.
    expect(sourceOf(parts[1])?.block).toMatchObject({ type: 'tool_use', id: 'toolu_1' });
  });

  it('tells how far the content of a file is written, the last of it before the end of its request', async () => {
    const api = await standIn([
      [
        START,
        ...tool(0, 'toolu_1', 'create_file', [
          '{"path":"game.js","con',
          'tent":"one\\ntwo',
          '\\nthree\\n"}',
        ]),
        ...ending('tool_use'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    const steps = events.flatMap((event) => (event.type === 'tool' ? [event] : []));
    expect(steps.at(0)?.step).toBe('start');
    expect(steps.at(-1)?.step).toBe('end');
    // How often it is told depends on the time the pieces take: once or more.
    const told = steps.flatMap((step) => (step.step === 'input' ? [step] : []));
    expect(told.length).toBeGreaterThanOrEqual(1);
    expect(told.at(-1)).toStrictEqual({
      type: 'tool',
      key: steps[0]?.key,
      step: 'input',
      name: 'create_file',
      target: 'game.js',
      lines: 3,
    });
    // Nothing of the content is in what is told.
    expect(JSON.stringify(steps)).not.toContain('two');
  });

  it('gives each of several requests of one reply a key of its own', async () => {
    const api = await standIn([
      [
        START,
        ...tool(0, 'toolu_1', 'read_file', ['{"path":"a.ts"}']),
        ...tool(1, 'toolu_2', 'list_files', []),
        ...ending('tool_use'),
      ],
    ]);

    const requests = toolRequestsOf(partsOf(await ask(api.model, [QUESTION])));

    expect(requests.map((request) => [request.providerId, request.state])).toEqual([
      ['toolu_1', 'valid'],
      ['toolu_2', 'valid'],
    ]);
    expect(new Set(requests.map((request) => request.key)).size).toBe(2);
    expect(requests[1]).toMatchObject({ rawInput: '', input: {} });
  });

  it('sends the results back in the next message, each naming its request, before any text', async () => {
    const api = await standIn([
      [
        START,
        ...tool(0, 'toolu_1', 'read_file', ['{"path":"a.ts"}']),
        ...tool(1, 'toolu_2', 'list_files', ['{}']),
        ...ending('tool_use'),
      ],
      [START, ...text(0, 'It says x.'), ...ending('end_turn')],
    ]);
    const first = partsOf(await ask(api.model, [QUESTION]));
    const [one, two] = toolRequestsOf(first);
    const results: ChatMessage = {
      role: 'user',
      parts: [
        {
          kind: 'tool-result',
          result: { requestKey: one?.key ?? '', content: '1: x', failed: false },
        },
        {
          kind: 'tool-result',
          result: { requestKey: two?.key ?? '', content: 'no such folder', failed: true },
        },
        { kind: 'text', text: 'and be quick' },
      ],
    };

    const events = await ask(api.model, [QUESTION, { role: 'assistant', parts: first }, results]);

    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'end' });
    const sent = api.requests[1]?.messages as { role: string; content: unknown }[];
    expect(sent[1]).toStrictEqual({
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
        { type: 'tool_use', id: 'toolu_2', name: 'list_files', input: {} },
      ],
    });
    expect(sent[2]).toStrictEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: '1: x' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'no such folder', is_error: true },
        { type: 'text', text: 'and be quick' },
      ],
    });
  });

  it('tells a request for a tool that was not offered as invalid', async () => {
    const api = await standIn([
      [START, ...tool(0, 'toolu_1', 'delete_all', ['{}']), ...ending('tool_use')],
    ]);

    const events = await ask(api.model, [QUESTION]);

    expect(events[1]).toMatchObject({ type: 'tool', step: 'end', state: 'invalid' });
    expect(toolRequestsOf(partsOf(events))[0]).toMatchObject({
      state: 'invalid',
      problem: 'there is no tool named "delete_all"',
    });
  });

  it('tells a request that the output limit cut off as incomplete, and does not wait for tools', async () => {
    const api = await standIn([
      [
        START,
        ...text(0, 'I will write it.'),
        ...tool(1, 'toolu_1', 'read_file', ['{"path":"a'], false),
        ...ending('max_tokens'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    expect(events.at(-2)).toMatchObject({ type: 'tool', step: 'end', state: 'incomplete' });
    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'max_tokens' });
    expect(toolRequestsOf(partsOf(events))[0]).toMatchObject({
      state: 'incomplete',
      rawInput: '{"path":"a',
    });
  });

  it('gives up a reply whose tool input grows past what a reply may hold, and keeps nothing of it', async () => {
    const piece = `"${'a'.repeat(300_000)}",`;
    const api = await standIn([
      [
        START,
        ...tool(0, 'toolu_1', 'read_file', ['{"list":[', piece, piece]),
        // Two requests together count as one amount.
        ...tool(1, 'toolu_2', 'read_file', ['{"list":[', piece, piece, '"z"]}']),
        ...ending('tool_use'),
      ],
    ]);
    const events: ModelEvent[] = [];
    const read = async () => {
      for await (const event of api.model.stream({
        messages: [QUESTION],
        signal: new AbortController().signal,
        tools: [READ],
      })) {
        events.push(event);
      }
    };

    await expect(read()).rejects.toMatchObject({
      kind: 'unexpected',
      message: 'the reply held tool input larger than a reply may',
    });
    // No end, and so no parts: nothing of the reply can be acted on or kept.
    expect(events.some((event) => event.type === 'end')).toBe(false);
  });

  it('keeps every request of a reply that asks for more tools than are run at once', async () => {
    const api = await standIn([
      [
        START,
        ...Array.from({ length: MAX_TOOL_REQUESTS + 1 }, (_, index) =>
          tool(index, `toolu_${String(index)}`, 'list_files', ['{}']),
        ).flat(),
        ...ending('tool_use'),
      ],
    ]);

    const requests = toolRequestsOf(partsOf(await ask(api.model, [QUESTION])));

    expect(requests).toHaveLength(MAX_TOOL_REQUESTS + 1);
    expect(requests.every((request) => request.state === 'valid')).toBe(true);
  });

  it('gives up a reply that asks for far more tools than any model does', async () => {
    const api = await standIn([
      [
        START,
        ...Array.from({ length: MAX_KEPT_TOOL_REQUESTS + 1 }, (_, index) =>
          tool(index, `toolu_${String(index)}`, 'list_files', ['{}']),
        ).flat(),
        ...ending('tool_use'),
      ],
    ]);

    await expect(ask(api.model, [QUESTION])).rejects.toMatchObject({
      message: 'the reply asked for more tools at once than a reply may',
    });
  });

  it('reports a reply that waits for tools though none were offered', async () => {
    const api = await standIn([
      [START, ...tool(0, 'toolu_1', 'read_file', ['{}']), ...ending('tool_use')],
    ]);

    await expect(ask(api.model, [QUESTION], [])).rejects.toBeInstanceOf(ModelError);
  });

  it('gives a request of another provider an id this API takes, and its result the same one', async () => {
    const api = await standIn([[START, ...text(0, 'Done.'), ...ending('end_turn')]]);
    const foreign: ChatMessage = {
      role: 'assistant',
      parts: [
        {
          kind: 'tool-request',
          request: {
            key: 'key one',
            providerId: 'call:not/allowed here',
            name: 'read_file',
            rawInput: '{"path":"a.ts"}',
            state: 'valid',
            input: { path: 'a.ts' },
          },
        },
        {
          kind: 'tool-request',
          request: {
            key: 'key-two',
            name: 'read_file',
            rawInput: '{"path": ',
            state: 'invalid',
            problem: 'the input is not valid JSON',
          },
        },
      ],
    };
    const results: ChatMessage = {
      role: 'user',
      parts: [
        { kind: 'tool-result', result: { requestKey: 'key one', content: '1: x', failed: false } },
        {
          kind: 'tool-result',
          result: { requestKey: 'key-two', content: 'the input is not valid JSON', failed: true },
        },
      ],
    };

    await ask(api.model, [QUESTION, foreign, results]);

    const sent = api.requests[0]?.messages as { role: string; content: Body[] }[];
    const ids = (sent[1]?.content ?? []).map((block) => String(block.id));
    expect(sent[1]?.content).toMatchObject([
      { type: 'tool_use', name: 'read_file', input: { path: 'a.ts' } },
      { type: 'tool_use', name: 'read_file', input: {} },
    ]);
    for (const id of ids) {
      expect(id).toMatch(/^icode_[0-9a-f]{32}$/);
    }
    expect(sent[2]?.content.map((block) => block.tool_use_id)).toEqual(ids);
  });

  it('gives requests whose keys or ids look alike ids of their own', async () => {
    const api = await standIn([[START, ...text(0, 'Done.'), ...ending('end_turn')]]);
    const long = 'k'.repeat(80);
    const keys = ['key one', 'key_one', `${long}1`, `${long}2`, 'dup-a', 'dup-b'];
    const request = (key: string, providerId?: string) => ({
      kind: 'tool-request' as const,
      request: {
        key,
        ...(providerId === undefined ? {} : { providerId }),
        name: 'read_file',
        rawInput: '{}',
        state: 'valid' as const,
        input: {},
      },
    });
    const asking: ChatMessage = {
      role: 'assistant',
      parts: keys.map((key) => request(key, key.startsWith('dup') ? 'call_same' : undefined)),
    };
    const results: ChatMessage = {
      role: 'user',
      parts: keys.map((requestKey) => ({
        kind: 'tool-result',
        result: { requestKey, content: 'x', failed: false },
      })),
    };

    await ask(api.model, [QUESTION, asking, results]);

    const sent = api.requests[0]?.messages as { role: string; content: Body[] }[];
    const ids = (sent[1]?.content ?? []).map((block) => String(block.id));
    expect(new Set(ids).size).toBe(keys.length);
    expect(ids[4]).toBe('call_same');
    expect(sent[2]?.content.map((block) => block.tool_use_id)).toEqual(ids);
  });

  it('answers the request that survives a switch of model, in the next request', async () => {
    const reply = [
      START,
      ...tool(0, 'toolu_old', 'read_file', ['{"path":"old.ts"}']),
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'fallback', from: { model: 'model-a' }, to: { model: 'model-b' } },
      },
      { type: 'content_block_stop', index: 1 },
      ...tool(2, 'toolu_new', 'read_file', ['{"path":"new.ts"}']),
      ...ending('tool_use'),
    ];
    const api = await standIn([reply, [START, ...text(0, 'Done.'), ...ending('end_turn')]]);
    const first = partsOf(await ask(api.model, [QUESTION]));
    const key = toolRequestsOf(first)[0]?.key ?? '';
    const results: ChatMessage = {
      role: 'user',
      parts: [{ kind: 'tool-result', result: { requestKey: key, content: '1: x', failed: false } }],
    };

    await ask(api.model, [QUESTION, { role: 'assistant', parts: first }, results]);

    const sent = api.requests[1]?.messages as { role: string; content: Body[] }[];
    // What the first model asked for is not sent back, and nothing answers it.
    expect(sent[1]?.content.map((block) => block.type)).toEqual(['fallback', 'tool_use']);
    expect(sent[1]?.content[1]).toMatchObject({ id: 'toolu_new' });
    expect(sent[2]?.content).toStrictEqual([
      { type: 'tool_result', tool_use_id: 'toolu_new', content: '1: x' },
    ]);
  });

  it('sends nothing when requests and results are not paired', async () => {
    const api = await standIn([]);
    const asking: ChatMessage = {
      role: 'assistant',
      parts: [
        {
          kind: 'tool-request',
          request: { key: 'k', name: 'read_file', rawInput: '{}', state: 'valid', input: {} },
        },
      ],
    };

    await expect(ask(api.model, [QUESTION, asking])).rejects.toThrow(
      'the conversation cannot be sent',
    );
    expect(api.requests).toEqual([]);
  });

  it('does not act on what a model asked for before another model took over', async () => {
    const api = await standIn([
      [
        START,
        ...tool(0, 'toolu_old', 'read_file', ['{"path":"old.ts"}']),
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'fallback', from: { model: 'model-a' }, to: { model: 'model-b' } },
        },
        { type: 'content_block_stop', index: 1 },
        ...tool(2, 'toolu_new', 'read_file', ['{"path":"new.ts"}']),
        ...ending('tool_use'),
      ],
    ]);

    const parts = partsOf(await ask(api.model, [QUESTION]));

    expect(parts.map((part) => part.kind)).toEqual(['provider', 'provider', 'tool-request']);
    expect(toolRequestsOf(parts).map((request) => request.providerId)).toEqual(['toolu_new']);
  });
});
