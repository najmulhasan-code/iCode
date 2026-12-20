import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type ChatMessage, type ModelEvent, ModelError, textMessage } from './model.js';
import { createOpenAICompatibleModel } from './openai.js';
import {
  MAX_TOOL_INPUT_BYTES,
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

/** A local server that stands in for the API and answers each request with the next list of chunks. */
async function standIn(replies: readonly (readonly Body[])[]) {
  const requests: Body[] = [];
  const server = createServer((request, response: ServerResponse) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      text += chunk;
    });
    request.on('end', () => {
      requests.push(JSON.parse(text) as Body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of replies[requests.length - 1] ?? []) {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      response.end('data: [DONE]\n\n');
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
  const model = createOpenAICompatibleModel({
    apiKey: 'test-key',
    model: 'some-model',
    baseURL: `http://127.0.0.1:${String(port)}`,
    maxRetries: 0,
  });
  return { requests, model };
}

const base = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: 'stand-in' };
const delta = (value: Body): Body => ({
  ...base,
  choices: [{ index: 0, delta: value, finish_reason: null }],
});
const words = (content: string): Body => delta({ content });
/** One piece of the tool request with the given index. */
const piece = (index: number, more: { id?: string; name?: string; args?: string }): Body =>
  delta({
    tool_calls: [
      {
        index,
        ...(more.id === undefined ? {} : { id: more.id, type: 'function' }),
        function: {
          ...(more.name === undefined ? {} : { name: more.name }),
          ...(more.args === undefined ? {} : { arguments: more.args }),
        },
      },
    ],
  });
const finish = (reason: string): Body => ({
  ...base,
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
});

async function ask(
  model: ReturnType<typeof createOpenAICompatibleModel>,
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

describe('the OpenAI-compatible adapter and tools', () => {
  it('offers the tools in the order given, each as a function with its schema', async () => {
    const api = await standIn([[words('Hello.'), finish('stop')]]);

    await ask(api.model, [QUESTION]);

    expect(api.requests[0]?.tools).toStrictEqual([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: READ.description,
          parameters: READ.inputSchema,
        },
      },
      {
        type: 'function',
        function: {
          name: 'list_files',
          description: LIST.description,
          parameters: LIST.inputSchema,
        },
      },
    ]);
  });

  it('offers no tools when none are given, and keeps a plain reply as its text', async () => {
    const api = await standIn([[words('Hello.'), finish('stop')]]);

    const events = await ask(api.model, [QUESTION], []);

    expect(api.requests[0]).not.toHaveProperty('tools');
    expect(events.at(-1)).toStrictEqual({ type: 'end', reason: 'end', model: 'stand-in' });
  });

  it('tells how far the content of a file is written, the last of it before the end of its request', async () => {
    const api = await standIn([
      [
        piece(0, { id: 'call_a', name: 'create_file', args: '{"path":"game.js","con' }),
        piece(0, { args: 'tent":"one\\ntwo' }),
        piece(0, { args: '\\nthree\\n"}' }),
        finish('tool_calls'),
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

  it('tells the last of what a request wrote once the next request begins', async () => {
    const api = await standIn([
      [
        piece(0, { id: 'call_a', name: 'create_file', args: '{"path":"a.js","con' }),
        piece(0, { args: 'tent":"one\\ntwo\\nthree\\n"}' }),
        piece(1, { id: 'call_b', name: 'create_file', args: '{"path":"b.js","con' }),
        piece(1, { args: 'tent":"one\\n"}' }),
        finish('tool_calls'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    const steps = events.flatMap((event) => (event.type === 'tool' ? [event] : []));
    const first = steps[0]?.key;
    const second = steps.findIndex((step) => step.step === 'start' && step.key !== first);
    // However often the first was told: the last time is whole, and before the second begins.
    const last = steps.findLastIndex((step) => step.step === 'input' && step.key === first);
    expect(steps[last]).toMatchObject({ target: 'a.js', lines: 3 });
    expect(second).toBeGreaterThan(0);
    expect(last).toBeLessThan(second);
    // Each request still ends once.
    expect(steps.filter((step) => step.step === 'end')).toHaveLength(2);
  });

  it('assembles requests whose pieces arrive mixed, each by its index', async () => {
    const api = await standIn([
      [
        words('I will look.'),
        piece(0, { id: 'call_a', name: 'read_file', args: '{"pa' }),
        piece(1, { id: 'call_b', name: 'list_files', args: '' }),
        piece(0, { args: 'th":"a' }),
        piece(1, { args: '{}' }),
        piece(0, { args: '.ts"}' }),
        finish('tool_calls'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    expect(
      events.map((event) => (event.type === 'tool' ? `${event.type} ${event.step}` : event.type)),
    ).toEqual(['text', 'tool start', 'tool start', 'tool input', 'tool end', 'tool end', 'end']);
    // What a request works on is told once it is written, before its end.
    expect(events[3]).toMatchObject({ step: 'input', name: 'read_file', target: 'a.ts' });
    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'tool_use' });
    const parts = partsOf(events);
    expect(parts[0]).toStrictEqual({ kind: 'text', text: 'I will look.' });
    const requests = toolRequestsOf(parts);
    expect(requests).toMatchObject([
      {
        providerId: 'call_a',
        name: 'read_file',
        rawInput: '{"path":"a.ts"}',
        state: 'valid',
        input: { path: 'a.ts' },
      },
      { providerId: 'call_b', name: 'list_files', rawInput: '{}', state: 'valid', input: {} },
    ]);
    expect(new Set(requests.map((request) => request.key)).size).toBe(2);
  });

  it('sends each result back as a message of its own, a failure marked in its text, then what the person wrote', async () => {
    const api = await standIn([
      [
        piece(0, { id: 'call_a', name: 'read_file', args: '{"path":"a.ts"}' }),
        piece(1, { id: 'call_b', name: 'list_files', args: '{}' }),
        finish('tool_calls'),
      ],
      [words('It says x.'), finish('stop')],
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

    await ask(api.model, [QUESTION, { role: 'assistant', parts: first }, results]);

    expect((api.requests[1]?.messages as Body[]).slice(1)).toStrictEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_a',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
          { id: 'call_b', type: 'function', function: { name: 'list_files', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_a', content: '1: x' },
      { role: 'tool', tool_call_id: 'call_b', content: 'ERROR: no such folder' },
      { role: 'user', content: 'and be quick' },
    ]);
  });

  it('sends no empty message of the person after results alone', async () => {
    const api = await standIn([[words('Done.'), finish('stop')]]);
    const asking: ChatMessage = {
      role: 'assistant',
      parts: [
        { kind: 'text', text: 'Looking.' },
        {
          kind: 'tool-request',
          request: {
            key: 'k',
            providerId: 'call_a',
            name: 'read_file',
            rawInput: '{}',
            state: 'valid',
            input: {},
          },
        },
      ],
    };
    const results: ChatMessage = {
      role: 'user',
      parts: [{ kind: 'tool-result', result: { requestKey: 'k', content: 'x', failed: false } }],
    };

    await ask(api.model, [QUESTION, asking, results]);

    expect((api.requests[0]?.messages as Body[]).map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
    ]);
    expect((api.requests[0]?.messages as Body[])[1]).toMatchObject({ content: 'Looking.' });
  });

  it('gives a request an id of its own when its provider gave none, a doubled one, or one of another form', async () => {
    const api = await standIn([[words('Done.'), finish('stop')]]);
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
      parts: [
        request('k1', 'same'),
        request('k2', 'same'),
        request('k 3'),
        request('k4', 'toolu:other/form'),
      ],
    };
    const results: ChatMessage = {
      role: 'user',
      parts: ['k1', 'k2', 'k 3', 'k4'].map((requestKey) => ({
        kind: 'tool-result',
        result: { requestKey, content: 'x', failed: false },
      })),
    };

    await ask(api.model, [QUESTION, asking, results]);

    const sent = api.requests[0]?.messages as {
      tool_calls?: { id: string }[];
      tool_call_id?: string;
    }[];
    const ids = (sent[1]?.tool_calls ?? []).map((call) => call.id);
    expect(ids[0]).toBe('same');
    for (const id of ids.slice(1)) {
      expect(id).toMatch(/^call_[0-9a-f]{32}$/);
    }
    expect(new Set(ids).size).toBe(4);
    expect(sent.slice(2).map((message) => message.tool_call_id)).toEqual(ids);
  });

  it('sends an empty object for an input that was written badly', async () => {
    const api = await standIn([[words('Done.'), finish('stop')]]);
    const asking: ChatMessage = {
      role: 'assistant',
      parts: [
        {
          kind: 'tool-request',
          request: {
            key: 'k',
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
        {
          kind: 'tool-result',
          result: { requestKey: 'k', content: 'the input is not valid JSON', failed: true },
        },
      ],
    };

    await ask(api.model, [QUESTION, asking, results]);

    expect((api.requests[0]?.messages as Body[])[1]).toMatchObject({
      tool_calls: [{ function: { name: 'read_file', arguments: '{}' } }],
    });
  });

  it.each([
    [
      'an input that is no JSON',
      [piece(0, { id: 'c', name: 'read_file', args: '{"path": ' })],
      'the input is not valid JSON',
    ],
    [
      'a tool that was not offered',
      [piece(0, { id: 'c', name: 'delete_all', args: '{}' })],
      'there is no tool named "delete_all"',
    ],
    ['no name at all', [piece(0, { id: 'c', args: '{}' })], 'the request names no tool'],
  ])('tells a request with %s as invalid, with the reason', async (_name, chunks, problem) => {
    const api = await standIn([[...chunks, finish('tool_calls')]]);

    const events = await ask(api.model, [QUESTION]);

    expect(events.filter((event) => event.type === 'tool').map((event) => event.step)).toEqual([
      'start',
      'end',
    ]);
    expect(toolRequestsOf(partsOf(events))[0]).toMatchObject({ state: 'invalid', problem });
  });

  it('tells requests that the output limit cut off as incomplete, and does not wait for tools', async () => {
    const api = await standIn([
      [
        words('I will write it.'),
        piece(0, { id: 'c', name: 'read_file', args: '{"path":"a' }),
        finish('length'),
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

  it('keeps of an input that is too large only what an input may have, and tells it as invalid', async () => {
    const big = `"${'a'.repeat(300_000)}",`;
    const api = await standIn([
      [
        piece(0, { id: 'c', name: 'read_file', args: '{"list":[' }),
        ...[1, 2, 3, 4].map(() => piece(0, { args: big })),
        piece(0, { args: '"z"]}' }),
        finish('tool_calls'),
      ],
    ]);

    const request = toolRequestsOf(partsOf(await ask(api.model, [QUESTION])))[0];

    expect(request).toMatchObject({
      state: 'invalid',
      problem: 'the input is larger than a tool input may be',
    });
    expect(Buffer.byteLength(request?.rawInput ?? '')).toBeLessThanOrEqual(MAX_TOOL_INPUT_BYTES);
  });

  it('keeps one request more than are run at once, so that the model is told to ask again, and no further one', async () => {
    const api = await standIn([
      [
        ...Array.from({ length: 40 }, (_, index) =>
          piece(index, { id: `c${String(index)}`, name: 'list_files', args: '{}' }),
        ),
        finish('tool_calls'),
      ],
    ]);

    const requests = toolRequestsOf(partsOf(await ask(api.model, [QUESTION])));

    expect(requests).toHaveLength(MAX_TOOL_REQUESTS + 1);
  });

  it('does not hold a name or an id that a server sends without end', async () => {
    const api = await standIn([
      [
        piece(0, { id: 'i'.repeat(100_000), name: 'n'.repeat(600_000), args: '{}' }),
        piece(0, { name: 'n'.repeat(600_000) }),
        finish('tool_calls'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    const request = toolRequestsOf(partsOf(events))[0];
    expect(request?.name).toHaveLength(65);
    expect(request).toMatchObject({ state: 'invalid' });
    expect(request).not.toHaveProperty('providerId');
    expect(JSON.stringify(events).length).toBeLessThan(2_000);
  });

  it('keeps what a server wrote as a refusal with the text of the reply, in its order', async () => {
    const api = await standIn([
      [
        words('I looked. '),
        piece(0, { id: 'c', name: 'read_file', args: '{"pa' }),
        delta({ refusal: 'Cannot do that.' }),
        finish('stop'),
      ],
    ]);

    const events = await ask(api.model, [QUESTION]);

    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'refusal' });
    expect(partsOf(events)[0]).toStrictEqual({ kind: 'text', text: 'I looked. Cannot do that.' });
    expect(toolRequestsOf(partsOf(events))[0]).toMatchObject({ state: 'incomplete' });
  });

  it('passes over pieces of a shape it does not know', async () => {
    const api = await standIn([
      [
        delta({ tool_calls: 'not a list' }),
        delta({
          tool_calls: [
            null,
            'x',
            { index: 'zero' },
            { index: -1, function: { name: 'read_file' } },
          ],
        }),
        piece(0, { id: 'c', name: 'read_file', args: '{"path":"a.ts"}' }),
        delta({ tool_calls: [{ index: 0, id: 7, function: { name: 9, arguments: {} } }] }),
        finish('tool_calls'),
      ],
    ]);

    const requests = toolRequestsOf(partsOf(await ask(api.model, [QUESTION])));

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ providerId: 'c', name: 'read_file', state: 'valid' });
  });

  it('reports a reply that waits for tools though none were offered', async () => {
    const api = await standIn([
      [piece(0, { id: 'c', name: 'read_file', args: '{}' }), finish('tool_calls')],
    ]);

    await expect(ask(api.model, [QUESTION], [])).rejects.toBeInstanceOf(ModelError);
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
});
