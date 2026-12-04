import { describe, expect, it } from 'vitest';
import { createAnthropicModel } from './anthropic.js';
import {
  type ChatMessage,
  type MessagePart,
  type ModelEvent,
  type ProviderBlock,
  refuseTools,
  sourceOf,
  textMessage,
} from './model.js';
import { createOpenAICompatibleModel } from './openai.js';
import { createScriptedModel } from './testing/scriptedModel.js';
import {
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_REQUESTS,
  type ToolDefinition,
  type ToolRequest,
  completedToolRequest,
  incompleteToolRequest,
  isToolName,
  shownParts,
  toolRequestsOf,
  toolRequestsProblem,
  unpairedTools,
} from './tools.js';

const READ: ToolDefinition = {
  name: 'read_file',
  description: 'Returns lines of a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};
const OFFERED = [READ];
const call = (more: Partial<{ name: string; rawInput: string; providerId: string }> = {}) => ({
  key: 'k1',
  name: 'read_file',
  rawInput: '{"path":"a.ts"}',
  ...more,
});
const BLOCK: ProviderBlock = {
  adapter: 'anthropic',
  endpoint: 'https://api.example/',
  block: { type: 'thinking', signature: 'secret-signature' },
};
const valid = (key: string): ToolRequest => ({
  key,
  name: 'read_file',
  rawInput: '{}',
  state: 'valid',
  input: {},
});
const asking = (...keys: string[]): ChatMessage => ({
  role: 'assistant',
  parts: keys.map((key) => ({ kind: 'tool-request', request: valid(key) })),
});
const answering = (...keys: string[]): ChatMessage => ({
  role: 'user',
  parts: keys.map((key) => ({
    kind: 'tool-result',
    result: { requestKey: key, content: 'done', failed: false },
  })),
});

describe('a tool request whose input is whole', () => {
  it('is valid when its tool was offered and its input is a JSON object', () => {
    expect(completedToolRequest(call({ providerId: 'toolu_1' }), OFFERED)).toStrictEqual({
      key: 'k1',
      providerId: 'toolu_1',
      name: 'read_file',
      rawInput: '{"path":"a.ts"}',
      state: 'valid',
      input: { path: 'a.ts' },
    });
  });

  it('takes no input at all as an empty object', () => {
    expect(completedToolRequest(call({ rawInput: '  ' }), OFFERED)).toMatchObject({
      state: 'valid',
      input: {},
    });
  });

  it.each([
    ['names no tool', call({ name: '' }), 'the request names no tool'],
    [
      'names a tool that was not offered',
      call({ name: 'delete_all' }),
      'there is no tool named "delete_all"',
    ],
    [
      'has an input that is no JSON',
      call({ rawInput: '{"path": ' }),
      'the input is not valid JSON',
    ],
    ['has an input that is a list', call({ rawInput: '[1]' }), 'the input is not a JSON object'],
    ['has an input that is a text', call({ rawInput: '"a.ts"' }), 'the input is not a JSON object'],
    ['has an input that is nothing', call({ rawInput: 'null' }), 'the input is not a JSON object'],
    [
      'has an input that is too large',
      call({ rawInput: `{"path":"${'a'.repeat(MAX_TOOL_INPUT_BYTES)}"}` }),
      'the input is larger than a tool input may be',
    ],
  ])('is invalid, with the reason, when it %s', (_name, made, problem) => {
    const request = completedToolRequest(made, OFFERED);

    expect(request).toMatchObject({ state: 'invalid', problem });
    // What the model wrote is kept as it wrote it.
    expect(request.rawInput).toBe(made.rawInput);
    expect('input' in request).toBe(false);
  });

  it('is invalid for every tool when none was offered', () => {
    expect(completedToolRequest(call(), [])).toMatchObject({ state: 'invalid' });
  });

  it('counts the size of an input in bytes', () => {
    const wide = `{"path":"${'é'.repeat(MAX_TOOL_INPUT_BYTES / 2)}"}`;

    expect(completedToolRequest(call({ rawInput: wide }), OFFERED)).toMatchObject({
      state: 'invalid',
    });
  });
});

describe('a tool request that was cut off', () => {
  it('is incomplete, and holds what had been written', () => {
    expect(incompleteToolRequest(call({ rawInput: '{"pa' }))).toStrictEqual({
      key: 'k1',
      name: 'read_file',
      rawInput: '{"pa',
      state: 'incomplete',
      problem: 'the reply ended while the input was being written',
    });
  });
});

describe('the name of a tool', () => {
  it.each(['read_file', 'A1', 'x'.repeat(64)])('may be %s', (name) => {
    expect(isToolName(name)).toBe(true);
  });

  it.each(['', 'read-file', 'read file', '../x', 'x'.repeat(65), 1, null])(
    'may not be %j',
    (name) => {
      expect(isToolName(name)).toBe(false);
    },
  );
});

describe('the tool requests of a reply', () => {
  const parts: MessagePart[] = [
    { kind: 'text', text: 'I will look.' },
    { kind: 'tool-request', request: valid('a') },
    { kind: 'provider', source: BLOCK },
    { kind: 'tool-request', request: valid('b') },
  ];

  it('are taken in the order the model made them', () => {
    expect(toolRequestsOf(parts).map((request) => request.key)).toEqual(['a', 'b']);
    expect(toolRequestsProblem(toolRequestsOf(parts))).toBeUndefined();
  });

  it('are not acted on when there are more than a reply may hold', () => {
    const many = Array.from({ length: MAX_TOOL_REQUESTS + 1 }, (_, index) => valid(String(index)));

    expect(toolRequestsProblem(many.slice(0, MAX_TOOL_REQUESTS))).toBeUndefined();
    expect(toolRequestsProblem(many)).toContain('at most 16 are taken');
  });

  it('are not acted on when two have the same key', () => {
    expect(toolRequestsProblem([valid('a'), valid('a')])).toBe(
      'two tool requests of the reply have the same key',
    );
  });
});

describe('what a client may be given of a message', () => {
  it('holds text, tool requests and results, and nothing that belongs to a provider', () => {
    const parts: MessagePart[] = [
      { kind: 'text', text: 'Looking.', source: BLOCK },
      { kind: 'provider', source: BLOCK },
      {
        kind: 'tool-request',
        request: { ...valid('a'), providerId: 'toolu_secret', rawInput: '{"raw":"text"}' },
        source: BLOCK,
      },
      {
        kind: 'tool-request',
        request: {
          key: 'b',
          name: 'nope',
          rawInput: '{',
          state: 'invalid',
          problem: 'the input is not valid JSON',
        },
      },
      { kind: 'tool-result', result: { requestKey: 'a', content: '1: x', failed: false } },
    ];

    const shown = shownParts(parts);

    expect(shown).toStrictEqual([
      { kind: 'text', text: 'Looking.' },
      { kind: 'tool-request', key: 'a', name: 'read_file', state: 'valid', input: {} },
      {
        kind: 'tool-request',
        key: 'b',
        name: 'nope',
        state: 'invalid',
        problem: 'the input is not valid JSON',
      },
      { kind: 'tool-result', requestKey: 'a', content: '1: x', failed: false },
    ]);
    const sent = JSON.stringify(shown);
    for (const hidden of ['secret-signature', 'toolu_secret', 'api.example', '{\\"raw\\"']) {
      expect(sent).not.toContain(hidden);
    }
  });
});

describe('the pairing of tool requests and results', () => {
  const user = textMessage('user', 'Read it.');
  const done = textMessage('assistant', 'Done.');

  it.each<[string, ChatMessage[]]>([
    ['a conversation without tools', [user, done]],
    [
      'requests answered in the next message, in their order',
      [user, asking('a', 'b'), answering('a', 'b'), done],
    ],
    [
      'two rounds of requests',
      [user, asking('a'), answering('a'), asking('b'), answering('b'), done],
    ],
  ])('accepts %s', (_name, messages) => {
    expect(unpairedTools(messages)).toBeUndefined();
  });

  it.each<[string, ChatMessage[]]>([
    ['a request without a result', [user, asking('a')]],
    ['a request answered later', [user, asking('a'), done, answering('a')]],
    ['results in another order', [user, asking('a', 'b'), answering('b', 'a')]],
    ['one result missing', [user, asking('a', 'b'), answering('a')]],
    ['a result more', [user, asking('a'), answering('a', 'b')]],
    ['a result answered twice', [user, asking('a'), answering('a'), answering('a')]],
    ['a result without a request', [user, answering('a')]],
    [
      'a result in a message of the model',
      [user, asking('a'), { ...answering('a'), role: 'assistant' }],
    ],
    ['a request in a message of the person', [{ ...asking('a'), role: 'user' }, answering('a')]],
    [
      'two requests answered by one result whose key joins theirs',
      [user, asking('a', 'b'), answering('a\nb')],
    ],
    ['a result with an empty key and no request', [user, answering('')]],
    ['a request with an empty key', [user, asking(''), answering('')]],
    ['two requests with one key, answered twice', [user, asking('a', 'a'), answering('a', 'a')]],
    [
      'a request that was cut off, though it is answered',
      [
        user,
        {
          role: 'assistant',
          parts: [
            {
              kind: 'tool-request',
              request: {
                key: 'a',
                name: 'read_file',
                rawInput: '{',
                state: 'incomplete',
                problem: 'cut',
              },
            },
          ],
        },
        answering('a'),
      ],
    ],
  ])('refuses %s', (_name, messages) => {
    expect(unpairedTools(messages)).toEqual(expect.any(String));
  });
});

describe('what is kept of a tool request', () => {
  it('cannot be changed through the request, nor through what a client was given', () => {
    const request = completedToolRequest(
      call({ rawInput: '{"nested":{"path":"a.ts"},"list":[{"x":1}]}' }),
      OFFERED,
    );
    if (request.state !== 'valid') {
      throw new Error('not valid');
    }
    const nested = request.input.nested as { path: string };
    const list = request.input.list as { x: number }[];

    expect(() => {
      nested.path = 'changed';
    }).toThrow(TypeError);
    expect(() => {
      list.push({ x: 2 });
    }).toThrow(TypeError);

    const shown = shownParts([{ kind: 'tool-request', request }])[0];
    const given = (shown?.kind === 'tool-request' ? shown.input : undefined) as {
      nested: { path: string };
    };
    given.nested.path = 'changed by a client';
    expect(nested.path).toBe('a.ts');
  });
});

describe('the block a part was read from', () => {
  it('is given for a text, a provider part and a tool request, and never for a result', () => {
    expect(sourceOf({ kind: 'text', text: 'x', source: BLOCK })).toBe(BLOCK);
    expect(sourceOf({ kind: 'provider', source: BLOCK })).toBe(BLOCK);
    expect(sourceOf({ kind: 'tool-request', request: valid('a'), source: BLOCK })).toBe(BLOCK);
    expect(sourceOf({ kind: 'text', text: 'x' })).toBeUndefined();
    expect(
      sourceOf({ kind: 'tool-result', result: { requestKey: 'a', content: '', failed: false } }),
    ).toBeUndefined();
    expect(sourceOf(undefined)).toBeUndefined();
  });
});

describe('an adapter that does not carry tools yet', () => {
  const signal = new AbortController().signal;
  const plain = [textMessage('user', 'Hello')];

  it('lets a request without tools pass', () => {
    expect(() => {
      refuseTools({ messages: plain, signal }, 'Example');
      refuseTools({ messages: plain, signal, tools: [] }, 'Example');
    }).not.toThrow();
  });

  it.each<[string, { messages: ChatMessage[]; tools?: ToolDefinition[] }]>([
    ['offers tools', { messages: plain, tools: OFFERED }],
    ['holds a tool request', { messages: [...plain, asking('a')] }],
    ['holds a tool result', { messages: [...plain, answering('a')] }],
  ])('refuses in words a request that %s', (_name, request) => {
    expect(() => {
      refuseTools({ ...request, signal }, 'Example');
    }).toThrow('the Example adapter does not carry tools yet');
  });

  it.each([
    [
      'Anthropic',
      () => createAnthropicModel({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:9' }),
    ],
    [
      'OpenAI-compatible',
      () =>
        createOpenAICompatibleModel({
          apiKey: 'test-key',
          model: 'm',
          baseURL: 'http://127.0.0.1:9',
        }),
    ],
  ])('the %s adapter refuses tools before it sends anything', async (name, create) => {
    const model = create();
    const read = async () => {
      let events = 0;
      for await (const event of model.stream({ messages: plain, signal, tools: OFFERED })) {
        events += event.type === 'end' ? 0 : 1;
      }
      return events;
    };

    await expect(read()).rejects.toThrow(`the ${name} adapter does not carry tools yet`);
  });
});

describe('the scripted model', () => {
  async function reply(model: ReturnType<typeof createScriptedModel>, tools = OFFERED) {
    const events: ModelEvent[] = [];
    const messages = [textMessage('user', 'Read a.ts')];
    for await (const event of model.stream({
      messages,
      signal: new AbortController().signal,
      tools,
    })) {
      events.push(event);
    }
    return events;
  }

  it('gives text and tool requests in order, and waits for the results', async () => {
    const model = createScriptedModel([
      { steps: [{ text: 'I will look.' }, { tool: 'read_file', input: { path: 'a.ts' } }] },
    ]);

    const events = await reply(model);

    expect(events.slice(0, 3)).toStrictEqual([
      { type: 'text', text: 'I will look.' },
      { type: 'tool', key: 'r0-1', step: 'start', name: 'read_file' },
      { type: 'tool', key: 'r0-1', step: 'end', state: 'valid' },
    ]);
    const end = events[3];
    expect(end).toMatchObject({ type: 'end', reason: 'tool_use' });
    expect(end?.type === 'end' ? toolRequestsOf(end.parts ?? []) : []).toStrictEqual([
      {
        key: 'r0-1',
        providerId: 'call_0_1',
        name: 'read_file',
        rawInput: '{"path":"a.ts"}',
        state: 'valid',
        input: { path: 'a.ts' },
      },
    ]);
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]?.tools).toEqual(OFFERED);
    // What it noted is a copy: the tools that were given are not it.
    expect(model.asked[0]?.tools[0]).not.toBe(READ);
  });

  it('gives a request with a bad input as invalid, and one that is cut off as incomplete', async () => {
    const model = createScriptedModel([
      {
        steps: [
          { tool: 'read_file', raw: '{"path": ' },
          { tool: 'unknown_tool' },
          { tool: 'read_file', raw: '{"pa', cut: true },
        ],
        end: 'max_tokens',
      },
    ]);

    const events = await reply(model);

    expect(events.filter((event) => event.type === 'tool' && event.step === 'end')).toMatchObject([
      { state: 'invalid' },
      { state: 'invalid' },
      { state: 'incomplete' },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'max_tokens' });
  });

  it('ends without waiting when it asked for no tool, and fails when the script says so', async () => {
    const model = createScriptedModel([
      { steps: [{ text: 'Done.' }] },
      { steps: [{ text: 'So' }], fail: new Error('the provider failed') },
    ]);

    expect((await reply(model)).at(-1)).toMatchObject({ type: 'end', reason: 'end' });
    await expect(reply(model)).rejects.toThrow('the provider failed');
    await expect(reply(model)).rejects.toThrow('the script holds no reply number 3');
  });
});
