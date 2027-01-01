import { createHash, createHmac } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { type Told, ToldLevels } from './effort.js';
import type { ChatMessage, Effort, Model, ModelEvent } from './model.js';
import { createOpenAICompatibleModel } from './openai.js';
import { type Behaviour, describeModelContract } from '../testing/modelContract.js';
import { standIn } from '../testing/standIn.js';

type Chunk = Record<string, unknown>;

function startStream(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
}

function writeChunks(response: ServerResponse, chunks: readonly Chunk[]): void {
  for (const chunk of chunks) {
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
}

function finishStream(response: ServerResponse): void {
  response.write('data: [DONE]\n\n');
  response.end();
}

const base = {
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'stand-in-model',
};

const textChunk = (content: string): Chunk => ({
  ...base,
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});
const finishChunk = (reason: string): Chunk => ({
  ...base,
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
});
const usageChunk: Chunk = {
  ...base,
  choices: [],
  usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
};

function sendReply(response: ServerResponse, pieces: readonly string[], finish: string): void {
  startStream(response);
  writeChunks(response, [...pieces.map(textChunk), finishChunk(finish), usageChunk]);
  finishStream(response);
}

function sendError(
  response: ServerResponse,
  status: number,
  error: { message?: string; type?: string; code?: string },
): void {
  response.writeHead(status, { 'content-type': 'application/json', 'retry-after-ms': '1' });
  response.end(JSON.stringify({ error: { message: 'stand-in failure', ...error } }));
}

async function collect(model: Model): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  const request = {
    messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }] as const,
    signal: new AbortController().signal,
  };
  for await (const event of model.stream(request)) {
    events.push(event);
  }
  return events;
}

const modelFor = (url: string, retries = 0): Model =>
  createOpenAICompatibleModel({
    apiKey: 'test-key',
    model: 'some-model',
    baseURL: url,
    maxRetries: retries,
  });

const FINISH_BY_STOP = { end: 'stop', max_tokens: 'length', refusal: 'content_filter' } as const;

describeModelContract('OpenAI-compatible adapter', {
  apiKey: 'test-key',
  createModel: modelFor,
  respond(response: ServerResponse, behaviour: Behaviour): void {
    if ('reply' in behaviour) {
      sendReply(response, behaviour.reply, FINISH_BY_STOP[behaviour.stop]);
    } else if ('stall' in behaviour) {
      startStream(response);
      writeChunks(response, behaviour.stall.map(textChunk));
    } else {
      sendError(
        response,
        behaviour.status,
        behaviour.message === undefined ? {} : { message: behaviour.message },
      );
    }
  },
});

describe('OpenAI-compatible adapter', () => {
  it('does not follow a redirect: the key goes to no address a server names', async () => {
    const other = await standIn((response) => {
      sendReply(response, ['ok'], 'stop');
    });
    const api = await standIn((response) => {
      response.writeHead(307, { location: `${other.url}/chat/completions` });
      response.end();
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({ kind: 'connection' });

    expect(api.requests).toHaveLength(1);
    expect(other.requests).toEqual([]);
  });

  it('asks the own address of OpenAI when none is given, with the key it was made with and nothing of the environment', async () => {
    const asked: { url: string; headers: Headers }[] = [];
    const fake: typeof fetch = (input, init) => {
      asked.push({
        url: input instanceof Request ? input.url : String(input),
        headers: new Headers(input instanceof Request ? input.headers : init?.headers),
      });
      return Promise.reject(new TypeError('no network in a test'));
    };
    const names = [
      'OPENAI_BASE_URL',
      'OPENAI_CUSTOM_HEADERS',
      'OPENAI_ORG_ID',
      'OPENAI_PROJECT_ID',
    ];
    const before = names.map((name) => process.env[name]);
    process.env.OPENAI_BASE_URL = 'https://elsewhere.example/v1';
    process.env.OPENAI_CUSTOM_HEADERS = 'authorization: Bearer of-the-environment\nx-added: 1';
    process.env.OPENAI_ORG_ID = 'org-of-the-environment';
    process.env.OPENAI_PROJECT_ID = 'project-of-the-environment';
    try {
      const model = createOpenAICompatibleModel({
        apiKey: 'test-key',
        model: 'some-model',
        maxRetries: 0,
        fetch: fake,
      });
      await expect(collect(model)).rejects.toMatchObject({ kind: 'connection' });
    } finally {
      names.forEach((name, at) => {
        if (before[at] === undefined) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete process.env[name];
        } else {
          process.env[name] = before[at];
        }
      });
    }

    expect(asked.map((one) => one.url)).toEqual(['https://api.openai.com/v1/chat/completions']);
    expect(asked[0]?.headers.get('authorization')).toBe('Bearer test-key');
    expect(asked[0]?.headers.get('x-added')).toBeNull();
    expect(asked[0]?.headers.get('openai-organization')).toBeNull();
    expect(asked[0]?.headers.get('openai-project')).toBeNull();
  });

  it('is not made for an address without https on another computer', () => {
    expect(() => modelFor('http://models.example/v1')).toThrow(
      'the address of the API must begin with https://, unless the server is on this computer',
    );
  });

  it('sends the key, the model, the conversation and asks for usage', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'stop');
    });
    await collect(modelFor(api.url));

    const [request] = api.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/chat/completions');
    expect(request?.headers.authorization).toBe('Bearer test-key');
    expect(request?.body).toMatchObject({
      model: 'some-model',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('sends the standing instructions as the first message, and none when there are none', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'stop');
    });
    const ask = async (system?: string): Promise<void> => {
      const request = {
        ...(system === undefined ? {} : { system }),
        messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }] as const,
        signal: new AbortController().signal,
      };
      const events: unknown[] = [];
      for await (const event of modelFor(api.url).stream(request)) {
        events.push(event);
      }
    };
    await ask('Work in the workspace.');
    await ask();
    await ask('');

    expect((api.requests[0]?.body as { messages: unknown }).messages).toEqual([
      { role: 'system', content: 'Work in the workspace.' },
      { role: 'user', content: 'hi' },
    ]);
    expect((api.requests[1]?.body as { messages: unknown }).messages).toEqual([
      { role: 'user', content: 'hi' },
    ]);
    expect((api.requests[2]?.body as { messages: unknown }).messages).toEqual([
      { role: 'user', content: 'hi' },
    ]);
  });

  it('reports the tokens used and the model that answered', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'stop');
    });

    expect((await collect(modelFor(api.url))).at(-1)).toEqual({
      type: 'end',
      reason: 'end',
      usage: { inputTokens: 12, outputTokens: 7 },
      model: 'stand-in-model',
    });
  });

  it('reports the cached part of the input when the server names it', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [
        textChunk('ok'),
        finishChunk('stop'),
        {
          ...usageChunk,
          usage: {
            prompt_tokens: 120,
            completion_tokens: 7,
            total_tokens: 127,
            prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 15 },
          },
        },
      ]);
      finishStream(response);
    });

    expect((await collect(modelFor(api.url))).at(-1)).toMatchObject({
      usage: { inputTokens: 120, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 15 },
    });
  });

  it.each<[string, object]>([
    ['only cache details', { prompt_tokens_details: { cached_tokens: 100 } }],
    ['no output count', { prompt_tokens: 12 }],
    ['an output count of null', { prompt_tokens: 12, completion_tokens: null }],
    ['a negative input count', { prompt_tokens: -1, completion_tokens: 7 }],
    ['a count that is text', { prompt_tokens: '12', completion_tokens: 7 }],
    [
      'a cache count that is not a count',
      { prompt_tokens: 12, completion_tokens: 7, prompt_tokens_details: { cached_tokens: -1 } },
    ],
    [
      'a cache count larger than the input',
      { prompt_tokens: 12, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 13 } },
    ],
  ])('reports no usage when the server sends %s', async (_name, usage) => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [
        textChunk('ok'),
        finishChunk('stop'),
        { ...base, choices: [], usage },
      ]);
      finishStream(response);
    });

    const end = (await collect(modelFor(api.url))).at(-1);
    expect(end).toMatchObject({ type: 'end', reason: 'end' });
    expect(end).not.toHaveProperty('usage');
  });

  it('keeps counts of zero that the server reported', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [
        textChunk('ok'),
        finishChunk('stop'),
        { ...usageChunk, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
      ]);
      finishStream(response);
    });

    expect((await collect(modelFor(api.url))).at(-1)).toMatchObject({
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  });

  it('leaves the usage out when the server does not report it', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [textChunk('ok'), finishChunk('stop')]);
      finishStream(response);
    });

    const end = (await collect(modelFor(api.url))).at(-1);
    expect(end).toMatchObject({ type: 'end', reason: 'end' });
    expect(end).not.toHaveProperty('usage');
  });

  it('skips chunks that carry no text', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [
        { ...base, choices: [] },
        { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
        textChunk(''),
        { ...base, choices: [{ index: 0, delta: null, finish_reason: null }] },
        textChunk('answer'),
        finishChunk('stop'),
      ]);
      finishStream(response);
    });

    const texts = (await collect(modelFor(api.url))).filter((event) => event.type === 'text');
    expect(texts).toEqual([{ type: 'text', text: 'answer' }]);
  });

  it('reports a reply that was cut off before a finish reason as a failure', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [textChunk('partial')]);
      finishStream(response);
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'unexpected',
    });
  });

  it('reports a reply that stops to call a tool as a failure, because no tools were offered', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['x'], 'tool_calls');
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({ kind: 'unexpected' });
  });

  it.each([
    { type: 'invalid_request_error', code: 'context_length_exceeded' },
    { type: 'exceed_context_size_error' },
    { type: 'BadRequestError', message: "This model's maximum context length is 32768 tokens." },
    {
      type: 'BadRequestError',
      message: 'The decoder prompt (length 9) is longer than the maximum model length of 8.',
    },
  ])('reports a conversation longer than the model accepts as such: %o', async (error) => {
    const api = await standIn((response) => {
      sendError(response, 400, error);
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'context_overflow',
      status: 400,
    });
  });

  it('has no way to ask for the limits of a model', () => {
    expect('limits' in modelFor('http://127.0.0.1:9')).toBe(false);
  });

  it('reports an exhausted quota as a permission problem and does not retry it away', async () => {
    const api = await standIn((response) => {
      sendError(response, 429, { type: 'insufficient_quota', code: 'insufficient_quota' });
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'permission',
      status: 429,
    });
  });

  it('shows a refusal written to its own field and reports the reply as refused', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [
        { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { refusal: 'I cannot ' }, finish_reason: null }] },
        {
          ...base,
          choices: [{ index: 0, delta: { refusal: 'help with that.' }, finish_reason: null }],
        },
        finishChunk('stop'),
      ]);
      finishStream(response);
    });

    expect(await collect(modelFor(api.url))).toEqual([
      { type: 'text', text: 'I cannot ' },
      { type: 'text', text: 'help with that.' },
      { type: 'end', reason: 'refusal', model: 'stand-in-model' },
    ]);
  });

  it('keeps an unexpected finish reason, which is server text, out of the error', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['x'], 'leaked test-key');
    });

    const failure = await collect(modelFor(api.url)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'ModelError', kind: 'unexpected' });
    expect(failure instanceof Error ? failure.message : 'test-key').not.toContain('test-key');
  });

  it('leaves out the usage option when it is switched off', async () => {
    const api = await standIn((response, request) => {
      if ('stream_options' in request.body) {
        sendError(response, 400, { type: 'invalid_request_error' });
      } else {
        startStream(response);
        writeChunks(response, [textChunk('ok'), finishChunk('stop')]);
        finishStream(response);
      }
    });
    const strict = createOpenAICompatibleModel({
      apiKey: 'test-key',
      model: 'some-model',
      baseURL: api.url,
      maxRetries: 0,
      reportUsage: false,
    });

    expect((await collect(strict)).at(-1)).toMatchObject({ type: 'end', reason: 'end' });
    expect(api.requests[0]?.body).not.toHaveProperty('stream_options');
    await expect(collect(modelFor(api.url))).rejects.toMatchObject({ kind: 'invalid_request' });
  });

  it.each(['constructor', 'toString', '__proto__', 'no_such_code'])(
    'does not mistake the error code %s for a known one',
    async (code) => {
      const api = await standIn((response) => {
        sendError(response, 500, { type: code, code });
      });

      await expect(collect(modelFor(api.url))).rejects.toMatchObject({
        name: 'ModelError',
        kind: 'overloaded',
      });
    },
  );

  it('reports an error sent inside an open stream', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeChunks(response, [
        textChunk('partial'),
        { error: { message: 'boom', type: 'server_error', code: 'server_error' } },
      ]);
      finishStream(response);
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'overloaded',
    });
  });
});

describe('the effort the person chose', () => {
  const choose = async (model: Model, effort: Effort, reply?: string): Promise<ModelEvent[]> => {
    const events: ModelEvent[] = [];
    for await (const event of model.stream({
      messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }],
      signal: new AbortController().signal,
      effort,
      ...(reply === undefined ? {} : { reply }),
    })) {
      events.push(event);
    }
    return events;
  };

  /** A model whose service has said that it takes High. */
  const takesHigh = (url: string, told: Partial<Told> = {}): Model => {
    const toldLevels = new ToldLevels();
    toldLevels.keep(
      url,
      'test-key',
      new Map([['some-model', { levels: ['high'], nested: false, ...told }]]),
    );
    return createOpenAICompatibleModel({
      apiKey: 'test-key',
      model: 'some-model',
      baseURL: url,
      maxRetries: 0,
      toldLevels,
    });
  };

  it('goes in the field the server names, and a level it does not name is left out', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'stop');
    });

    await choose(takesHigh(api.url), 'high');
    await choose(takesHigh(api.url, { nested: true }), 'high');
    await choose(takesHigh(api.url), 'medium');

    const sent = api.requests.map(({ body }) => [body.reasoning_effort, body.reasoning]);
    expect(sent).toEqual([
      ['high', undefined],
      [undefined, { effort: 'high' }],
      [undefined, undefined],
    ]);
  });

  it('is learned once from the list of the server, and again a minute after that failed', async () => {
    let lists = 0;
    let answer = (): Response => new Response('', { status: 503 });
    let time = 0;
    const bodies: Record<string, unknown>[] = [];
    const network: typeof fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/models')) {
        lists += 1;
        return Promise.resolve(answer());
      }
      const body = typeof init?.body === 'string' ? init.body : '{}';
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      return Promise.resolve(
        new Response(`data: ${JSON.stringify(finishChunk('stop'))}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    };
    const model = createOpenAICompatibleModel({
      apiKey: 'test-key',
      model: 'some-model',
      baseURL: 'https://models.example/v1',
      maxRetries: 0,
      fetch: network,
      now: () => time,
    });

    // Without the word of the server no level is shown, and none is sent.
    expect(await model.effortLevels?.()).toEqual([]);
    await choose(model, 'low', 'first');
    expect(lists).toBe(1);

    // An empty list, as of a server that is still starting, says nothing either.
    answer = () => Response.json({ data: [] });
    time = 60_000;
    expect(await model.effortLevels?.()).toEqual([]);
    expect(lists).toBe(2);

    const entry = { id: 'some-model', reasoning: { supported_efforts: ['low'] } };
    answer = () => Response.json({ data: [entry] });
    time = 120_000;
    expect(await model.effortLevels?.()).toEqual(['low']);
    // The reply that began without a level goes on without one.
    await choose(model, 'low', 'first');
    await choose(model, 'low', 'second');
    await choose(model, 'low', 'second');
    expect(lists).toBe(3);
    expect(bodies.map(({ reasoning }) => reasoning)).toEqual([
      undefined,
      undefined,
      { effort: 'low' },
      { effort: 'low' },
    ]);
  });

  it.each([400, 422])(
    'is sent once more without High when a request with it is refused with %i, and High is not sent again',
    async (status) => {
      const api = await standIn((response, request) => {
        if ('reasoning_effort' in request.body) {
          sendError(response, status, { message: 'unknown field' });
        } else {
          sendReply(response, ['ok'], 'stop');
        }
      });
      const model = takesHigh(api.url);
      expect(await model.effortLevels?.()).toEqual(['high']);

      expect((await choose(model, 'high')).at(-1)).toMatchObject({ type: 'end' });
      await choose(model, 'high');

      // A model that refused High offers no choice.
      expect(await model.effortLevels?.()).toEqual([]);

      expect(api.requests.map((request) => 'reasoning_effort' in request.body)).toEqual([
        true,
        false,
        false,
      ]);
    },
  );

  it('keeps High when the request without it is refused too, and reports that refusal', async () => {
    const api = await standIn((response) => {
      sendError(response, 400, { message: 'bad request' });
    });
    const model = takesHigh(api.url);

    await expect(choose(model, 'high')).rejects.toMatchObject({ kind: 'invalid_request' });
    await choose(model, 'high').catch(() => undefined);

    expect(api.requests.map((request) => 'reasoning_effort' in request.body)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  it('is not sent again for a failure that is not a refusal', async () => {
    const api = await standIn((response) => {
      sendError(response, 401, { message: 'bad key' });
    });

    await expect(choose(takesHigh(api.url), 'high')).rejects.toBeDefined();

    expect(api.requests).toHaveLength(1);
  });
});

describe('the reasoning a reply carries back', () => {
  const READ_TOOL = {
    name: 'read_file',
    description: 'Reads a file.',
    inputSchema: { type: 'object' },
  } as const;
  const delta = (fields: Chunk): Chunk => ({
    ...base,
    choices: [{ index: 0, delta: fields, finish_reason: null }],
  });
  interface Message {
    role: string;
    [field: string]: unknown;
  }
  /** Streams the chunks of each request in turn, then a plain reply. */
  const serve = async (replies: readonly (readonly Chunk[])[]) =>
    standIn((response, _request, count) => {
      startStream(response);
      writeChunks(response, replies[count - 1] ?? [textChunk('ok'), finishChunk('stop')]);
      finishStream(response);
    });
  const modelWith = (url: string, apiKey = 'test-key', model = 'some-model') =>
    createOpenAICompatibleModel({ apiKey, model, baseURL: url, maxRetries: 0 });
  /** Asks once, and returns the reply as the conversation keeps it. */
  const ask = async (
    model: Model,
    messages: readonly ChatMessage[],
  ): Promise<{ events: ModelEvent[]; kept: ChatMessage }> => {
    const events: ModelEvent[] = [];
    for await (const event of model.stream({
      messages,
      signal: new AbortController().signal,
      tools: [READ_TOOL],
    })) {
      events.push(event);
    }
    const end = events.at(-1);
    const parts =
      end?.type === 'end' && end.parts !== undefined
        ? end.parts
        : [{ kind: 'text' as const, text: '' }];
    return { events, kept: { role: 'assistant', parts } };
  };
  const question = (text: string): ChatMessage => ({
    role: 'user',
    parts: [{ kind: 'text', text }],
  });
  const resultsFor = (kept: ChatMessage): ChatMessage => ({
    role: 'user',
    parts: kept.parts.flatMap((part) =>
      part.kind === 'tool-request'
        ? [
            {
              kind: 'tool-result' as const,
              result: { requestKey: part.request.key, content: '1: x', failed: false },
            },
          ]
        : [],
    ),
  });
  const callChunk = (index: number, fields: Chunk): Chunk =>
    delta({ tool_calls: [{ index, ...fields }] });

  it('sends reasoning_content back on its message, in this turn and in later ones', async () => {
    const api = await serve([
      [
        delta({ reasoning_content: 'Look at ' }),
        delta({ reasoning_content: 'a.ts.' }),
        callChunk(0, {
          id: 'call_1',
          function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
        }),
        finishChunk('tool_calls'),
      ],
      [delta({ reasoning_content: 'It says x.' }), textChunk('x'), finishChunk('stop')],
    ]);
    const model = modelWith(api.url);
    const first = await ask(model, [question('Read a.ts')]);
    const history = [question('Read a.ts'), first.kept, resultsFor(first.kept)];
    const second = await ask(model, history);
    await ask(model, [...history, second.kept, question('And b.ts?')]);

    const sent = (n: number) => api.requests[n]?.body.messages as Message[];
    expect(sent(1)[1]).toMatchObject({ role: 'assistant', reasoning_content: 'Look at a.ts.' });
    expect(sent(2)[1]).toMatchObject({ reasoning_content: 'Look at a.ts.' });
    expect(sent(2)[3]).toMatchObject({
      role: 'assistant',
      content: 'x',
      reasoning_content: 'It says x.',
    });
  });

  describe('in a content that is a list', () => {
    const thought = (text: string, more: Chunk = {}): Chunk => ({
      type: 'thinking',
      thinking: [{ type: 'text', text }],
      ...more,
    });
    const said = (text: string): Chunk => ({ type: 'text', text });
    const textsOf = (events: readonly ModelEvent[]) =>
      events.flatMap((event) => (event.type === 'text' ? [event.text] : []));
    const assistantIn = (body: Record<string, unknown> | undefined) =>
      (body?.messages as Message[])[1];

    it('shows the whole answer and none of the thinking, and sends the list back joined', async () => {
      const api = await serve([
        [
          delta({ content: [thought('Let me ', { closed: false })] }),
          delta({ content: [thought('see.', { closed: true }), said('First ')] }),
          textChunk('second.'),
          finishChunk('stop'),
        ],
      ]);
      const model = modelWith(api.url);
      const { events, kept } = await ask(model, [question('Go')]);
      await ask(model, [question('Go'), kept, question('Again')]);

      expect(textsOf(events)).toEqual(['First ', 'second.']);
      expect(kept.parts.at(-1)).toEqual({ kind: 'text', text: 'First second.' });
      expect(assistantIn(api.requests[1]?.body)).toEqual({
        role: 'assistant',
        content: [thought('Let me see.', { closed: true }), said('First second.')],
      });
    });

    it('shows an answer that comes only in lists, and sends it back as plain text', async () => {
      const api = await serve([
        [delta({ content: [said('39')] }), delta({ content: [said('1')] }), finishChunk('stop')],
      ]);
      const model = modelWith(api.url);
      const { events } = await ask(model, [question('17 times 23?')]);

      expect(textsOf(events)).toEqual(['39', '1']);
      expect(events.at(-1)).not.toHaveProperty('parts');
    });

    it('sends the thinking before a tool call back with the call', async () => {
      const api = await serve([
        [
          delta({ content: [thought('Read it.', { signature: 's-1' })] }),
          delta({ content: [thought('Now.')] }),
          callChunk(0, { id: 'call_1', function: { name: 'read_file', arguments: '{}' } }),
          finishChunk('tool_calls'),
        ],
      ]);
      const model = modelWith(api.url);
      const { events, kept } = await ask(model, [question('Go')]);
      await ask(model, [question('Go'), kept, resultsFor(kept)]);

      expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'tool_use' });
      expect(assistantIn(api.requests[1]?.body)).toMatchObject({
        content: [thought('Read it.', { signature: 's-1' }), thought('Now.')],
        tool_calls: [{ id: 'call_1' }],
      });
    });

    it('sends another key the text alone, as it does a server that refuses the list', async () => {
      const api = await standIn((response, request) => {
        if (Array.isArray(assistantIn(request.body)?.content)) {
          sendError(response, 400, { message: 'content must be a string' });
          return;
        }
        startStream(response);
        writeChunks(response, [
          delta({ content: [thought('Private.'), said('ok')] }),
          finishChunk('stop'),
        ]);
        finishStream(response);
      });
      const model = modelWith(api.url);
      const { kept } = await ask(model, [question('Go')]);
      const history = [question('Go'), kept, question('Again')];
      await ask(modelWith(api.url, 'another-key'), history);
      await ask(model, history);

      const sent = api.requests.slice(1).map(({ body }) => assistantIn(body)?.content);
      expect(sent).toEqual(['ok', [thought('Private.'), said('ok')], 'ok']);
    });

    it('bounds the thinking by its text, whatever the number of its pieces', async () => {
      const small = Array.from({ length: 20_000 }, () => delta({ content: [thought('word')] }));
      const big = Array.from({ length: 17 }, () =>
        delta({ content: [thought('x'.repeat(64 * 1024))] }),
      );
      const api = await serve([
        [...small, textChunk('ok'), finishChunk('stop')],
        [...big, textChunk('ok'), finishChunk('stop')],
      ]);
      const model = modelWith(api.url);

      expect(textsOf((await ask(model, [question('Go')])).events)).toEqual(['ok']);
      await expect(ask(model, [question('Go')])).rejects.toMatchObject({ kind: 'unexpected' });
    }, 20_000);
  });

  it('keeps the signature of a tool call whole across pieces, on that call only', async () => {
    const api = await serve([
      [
        callChunk(0, {
          id: 'call_1',
          function: { name: 'read_file', arguments: '' },
          extra_content: { google: { thought_signature: 'sig-1' } },
        }),
        callChunk(0, {
          function: { arguments: '{"path":"a.ts"}' },
          extra_content: { google: { note: 'n' } },
        }),
        callChunk(1, {
          id: 'call_2',
          function: { name: 'read_file', arguments: '{"path":"b.ts"}' },
        }),
        finishChunk('tool_calls'),
      ],
    ]);
    const model = modelWith(api.url);
    const first = await ask(model, [question('Read both')]);
    await ask(model, [question('Read both'), first.kept, resultsFor(first.kept)]);

    const calls = (api.requests[1]?.body.messages as Message[])[1]?.tool_calls as Message[];
    expect(calls[0]?.extra_content).toEqual({ google: { thought_signature: 'sig-1', note: 'n' } });
    expect(calls[1]).not.toHaveProperty('extra_content');
  });

  it('fails a reply whose pieces give a call two different signatures, and runs nothing', async () => {
    const api = await serve([
      [
        callChunk(0, {
          id: 'call_1',
          function: { name: 'read_file', arguments: '{}' },
          extra_content: { google: { thought_signature: 'a' } },
        }),
        callChunk(0, { extra_content: { google: { thought_signature: 'b' } } }),
        finishChunk('tool_calls'),
      ],
    ]);

    await expect(ask(modelWith(api.url), [question('Read')])).rejects.toMatchObject({
      kind: 'unexpected',
    });
  });

  it('sends reasoning_details back in order, and reasoning under its own name', async () => {
    const api = await serve([
      [
        delta({
          reasoning: 'Think.',
          reasoning_details: [{ type: 'reasoning.text', text: 'one' }],
        }),
        delta({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'two' }] }),
        textChunk('Done.'),
        finishChunk('stop'),
      ],
    ]);
    const model = modelWith(api.url);
    const first = await ask(model, [question('Go')]);
    await ask(model, [question('Go'), first.kept, question('Again')]);

    const sent = (api.requests[1]?.body.messages as Message[])[1];
    expect(sent).toMatchObject({
      reasoning: 'Think.',
      reasoning_details: [
        { type: 'reasoning.text', text: 'one' },
        { type: 'reasoning.encrypted', data: 'two' },
      ],
    });
    expect(sent).not.toHaveProperty('reasoning_content');
  });

  it('sends nothing back to another address, model or key', async () => {
    const reply = [delta({ reasoning_content: 'Private.' }), textChunk('ok'), finishChunk('stop')];
    const api = await serve([reply, reply, reply, reply]);
    const first = await ask(modelWith(api.url), [question('Go')]);
    const history = [question('Go'), first.kept, question('Again')];
    const other = await standIn((response) => {
      sendReply(response, ['ok'], 'stop');
    });

    await ask(modelWith(api.url, 'another-key'), history);
    await ask(modelWith(api.url, 'test-key', 'another-model'), history);
    await ask(modelWith(other.url), history);

    for (const request of [api.requests[1], api.requests[2], other.requests[0]]) {
      expect((request?.body.messages as Message[])[1]).not.toHaveProperty('reasoning_content');
    }
  });

  it('sends without the reasoning, from then on, once a server refuses it', async () => {
    const api = await standIn((response, request) => {
      const sent = request.body.messages as Message[] | undefined;
      if (sent?.some((message) => 'reasoning' in message) === true) {
        sendError(response, 400, { message: 'unknown field reasoning' });
        return;
      }
      startStream(response);
      writeChunks(response, [delta({ reasoning: 'Think.' }), textChunk('ok'), finishChunk('stop')]);
      finishStream(response);
    });
    const model = modelWith(api.url);
    const first = await ask(model, [question('Go')]);
    const second = await ask(model, [question('Go'), first.kept, question('Again')]);
    await ask(model, [
      question('Go'),
      first.kept,
      question('Again'),
      second.kept,
      question('More'),
    ]);

    const carried = api.requests.map((request) =>
      (request.body.messages as Message[]).some((message) => 'reasoning' in message),
    );
    expect(carried).toEqual([false, true, false, false]);
  });

  it('reports a refusal that remains without quoting the reasoning', async () => {
    const api = await standIn((response, request) => {
      const sent = request.body.messages as Message[];
      if (sent.length > 1) {
        sendError(response, 400, { message: `bad request: ${JSON.stringify(sent)}` });
        return;
      }
      startStream(response);
      writeChunks(response, [
        delta({ reasoning: 'Secret plan.' }),
        textChunk('ok'),
        finishChunk('stop'),
      ]);
      finishStream(response);
    });
    const model = modelWith(api.url);
    const first = await ask(model, [question('Go')]);

    const failed = await ask(model, [question('Go'), first.kept, question('Again')]).catch(
      (error: unknown) => error,
    );
    expect(failed).toMatchObject({ kind: 'invalid_request', status: 400 });
    expect(
      JSON.stringify({ ...(failed as object), message: (failed as Error).message }),
    ).not.toContain('Secret plan.');
    expect(api.requests).toHaveLength(3);
  });

  it("keeps a field named __proto__ in a tool call's extra content", async () => {
    const api = await serve([
      [
        callChunk(0, {
          id: 'call_1',
          function: { name: 'read_file', arguments: '{}' },
          extra_content: { google: { a: 1 } },
        }),
        // Parsed, as a server's reply is, so the name stays a field.
        JSON.parse(
          '{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"extra_content":{"google":{"__proto__":{"b":2}}}}]},"finish_reason":null}]}',
        ) as Chunk,
        finishChunk('tool_calls'),
      ],
    ]);
    const model = modelWith(api.url);
    const first = await ask(model, [question('Go')]);
    await ask(model, [question('Go'), first.kept, resultsFor(first.kept)]);

    const raw = JSON.stringify((api.requests[1]?.body.messages as Message[])[1]);
    expect(raw).toContain('"__proto__":{"b":2}');
  });

  it('sends back no field the server did not document taking', async () => {
    const api = await serve([
      [
        delta({ reasoning_signature: 'unknown' }),
        callChunk(0, {
          id: 'call_1',
          signature: 'unknown',
          function: { name: 'read_file', arguments: '{}' },
        }),
        finishChunk('tool_calls'),
      ],
    ]);
    const model = modelWith(api.url);
    const first = await ask(model, [question('Go')]);
    await ask(model, [question('Go'), first.kept, resultsFor(first.kept)]);

    const sent = (api.requests[1]?.body.messages as Message[])[1];
    expect(JSON.stringify(sent)).not.toContain('unknown');
  });

  it('keeps nothing with the reasoning that could check a guessed key', async () => {
    const api = await serve([
      [delta({ reasoning_content: 'Think.' }), textChunk('ok'), finishChunk('stop')],
    ]);
    const { kept } = await ask(modelWith(api.url), [question('Go')]);
    const saved = JSON.stringify(kept);
    const fixed = createHmac('sha256', 'icode-reasoning-account').update('test-key').digest('hex');

    expect(saved).toContain('Think.');
    expect(saved).not.toContain('test-key');
    expect(saved).not.toContain(fixed.slice(0, 16));
    expect(saved).not.toContain(createHash('sha256').update('test-key').digest('hex').slice(0, 16));
  });

  it('fails a reply whose reasoning is past the bound before any tool can run', async () => {
    const big = 'x'.repeat(64 * 1024);
    const api = await serve([
      [
        ...Array.from({ length: 17 }, () => delta({ reasoning_content: big })),
        callChunk(0, { id: 'call_1', function: { name: 'read_file', arguments: '{}' } }),
        finishChunk('tool_calls'),
      ],
    ]);
    const events: ModelEvent[] = [];
    const failed = await (async () => {
      for await (const event of modelWith(api.url).stream({
        messages: [question('Go')],
        signal: new AbortController().signal,
        tools: [READ_TOOL],
      })) {
        events.push(event);
      }
    })().catch((error: unknown) => error);

    expect(failed).toMatchObject({ kind: 'unexpected' });
    expect((failed as Error).message).toContain('1 MiB');
    expect(events.some((event) => event.type === 'end')).toBe(false);
  });
});
