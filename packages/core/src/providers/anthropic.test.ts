import { type IncomingHttpHeaders, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  anthropicEndpoint,
  createAnthropicModel,
  echoAfterFallback,
  effortLevels,
  effortPlan,
} from './anthropic.js';
import { PROTOCOL_VERSION } from '@icode/protocol';
import {
  type ChatMessage,
  type Effort,
  type MessagePart,
  type Model,
  ModelConfigError,
  type ModelEvent,
  sourceOf,
} from './model.js';
import { serve } from '../server.js';
import { type Behaviour, describeModelContract } from '../testing/modelContract.js';

interface SeenRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

type Handler = (response: ServerResponse, request: SeenRequest, count: number) => void;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

/**
 * A local server that stands in for the Anthropic API. Questions about a
 * model go to `describe` and are recorded in `lookups`. Without `describe`
 * the server does not know the model, as a plain gateway would not.
 */
async function standIn(handler: Handler, describe?: (response: ServerResponse) => void) {
  const requests: SeenRequest[] = [];
  const lookups: SeenRequest[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      text += chunk;
    });
    request.on('end', () => {
      const seen: SeenRequest = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
      };
      if (request.method === 'GET') {
        lookups.push(seen);
        if (describe === undefined) {
          sendError(response, 404, 'not_found_error');
        } else {
          describe(response);
        }
        return;
      }
      requests.push(seen);
      handler(response, seen, requests.length);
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
  return { url: `http://127.0.0.1:${String(port)}`, requests, lookups };
}

function writeEvents(response: ServerResponse, events: readonly Record<string, unknown>[]): void {
  for (const event of events) {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
  }
}

function startStream(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
}

function replyEvents(pieces: readonly string[], stopReason: string, model = 'stand-in-model') {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...pieces.map((text) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    })),
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 7 },
    },
    { type: 'message_stop' },
  ];
}

function sendReply(response: ServerResponse, pieces: readonly string[], stopReason: string): void {
  startStream(response);
  writeEvents(response, replyEvents(pieces, stopReason));
  response.end();
}

function sendError(
  response: ServerResponse,
  status: number,
  type: string,
  message = `stand-in ${type}`,
): void {
  response.writeHead(status, { 'content-type': 'application/json', 'retry-after-ms': '1' });
  response.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

async function collect(
  model: Model,
  signal?: AbortSignal,
  memory?: Map<string, string>,
): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  const request = {
    messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }] as const,
    signal: signal ?? new AbortController().signal,
    ...(memory === undefined ? {} : { memory }),
  };
  for await (const event of model.stream(request)) {
    events.push(event);
  }
  return events;
}

function modelFor(
  url: string,
  extra: {
    model?: string;
    maxTokens?: number;
    retries?: number;
    log?: (line: string) => void;
  } = {},
) {
  return createAnthropicModel({
    apiKey: 'test-key',
    baseURL: url,
    maxRetries: extra.retries ?? 0,
    model: extra.model ?? 'claude-opus-5-5',
    ...(extra.maxTokens === undefined ? {} : { maxTokens: extra.maxTokens }),
    ...(extra.log === undefined ? {} : { log: extra.log }),
  });
}

describe('a reply', () => {
  it('is passed on as text events followed by one end event', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['Hello', ', ', 'world'], 'end_turn');
    });

    expect(await collect(modelFor(api.url, { model: 'stand-in-model' }))).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ', ' },
      { type: 'text', text: 'world' },
      {
        type: 'end',
        reason: 'end',
        usage: { inputTokens: 12, outputTokens: 7 },
        model: 'stand-in-model',
        parts: [
          {
            kind: 'text',
            text: 'Hello, world',
            source: {
              adapter: 'anthropic',
              endpoint: api.url,
              model: 'stand-in-model',
              block: { type: 'text', text: 'Hello, world' },
            },
          },
        ],
      },
    ]);
  });

  it('is requested with the key, the model, the conversation and the fallback option', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    await collect(modelFor(api.url));

    const [request] = api.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url).toMatch(/^\/v1\/messages/);
    expect(request?.headers.authorization).toBe('Bearer test-key');
    expect(request?.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(request?.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 64000,
      stream: true,
      fallbacks: 'default',
      cache_control: { type: 'ephemeral' },
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('sends the standing instructions apart from the conversation, and none when there are none', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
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

    expect(api.requests[0]?.body).toMatchObject({
      system: 'Work in the workspace.',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(api.requests[1]?.body).not.toHaveProperty('system');
    expect(api.requests[2]?.body).not.toHaveProperty('system');
  });

  it('counts cached input into the whole input and reports the cached parts', async () => {
    const api = await standIn((response) => {
      const events = replyEvents(['ok'], 'end_turn');
      const start = events[0] as { message: { usage: object } };
      start.message.usage = {
        input_tokens: 12,
        output_tokens: 1,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      };
      startStream(response);
      writeEvents(response, events);
      response.end();
    });

    expect((await collect(modelFor(api.url))).at(-1)).toMatchObject({
      usage: { inputTokens: 132, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 20 },
    });
  });

  it.each<[string, object]>([
    ['a negative cache count', { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: -1 }],
    [
      'a cache count that is a fraction',
      { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 0.5 },
    ],
    ['an input that is text', { input_tokens: '12', output_tokens: 1 }],
    [
      'counts too large to add',
      { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1, cache_read_input_tokens: 5 },
    ],
  ])('reports no usage after %s', async (_name, usage) => {
    const api = await standIn((response) => {
      const events = replyEvents(['ok'], 'end_turn');
      (events[0] as { message: { usage: object } }).message.usage = usage;
      startStream(response);
      writeEvents(response, events);
      response.end();
    });

    const end = (await collect(modelFor(api.url))).at(-1);
    expect(end).toMatchObject({ type: 'end', reason: 'end' });
    expect(end).not.toHaveProperty('usage');
  });

  it('leaves the cache mark out when caching is switched off', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    await collect(
      createAnthropicModel({
        apiKey: 'test-key',
        model: 'claude-opus-5-5',
        baseURL: api.url,
        cache: false,
      }),
    );

    expect(api.requests[0]?.body).not.toHaveProperty('cache_control');
  });

  it('takes the final counts when the end of the reply corrects the first ones', async () => {
    const api = await standIn((response) => {
      const events = replyEvents(['ok'], 'end_turn');
      const start = events[0] as { message: { usage: object } };
      start.message.usage = { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 100 };
      const delta = events.at(-2) as { usage: object };
      delta.usage = {
        output_tokens: 7,
        input_tokens: 30,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: null,
      };
      startStream(response);
      writeEvents(response, events);
      response.end();
    });

    const end = (await collect(modelFor(api.url))).at(-1);
    expect(end).toMatchObject({
      usage: { inputTokens: 230, outputTokens: 7, cacheReadTokens: 200 },
    });
    expect(end?.type === 'end' ? end.usage : undefined).not.toHaveProperty('cacheWriteTokens');
  });

  it('uses the model and the token limit it was configured with', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    await collect(modelFor(api.url, { model: 'another-model', maxTokens: 1000 }));

    expect(api.requests[0]?.body).toMatchObject({ model: 'another-model', max_tokens: 1000 });
  });

  it('names the model that took over after a fallback, including a second one', async () => {
    const api = await standIn((response) => {
      startStream(response);
      const events: Record<string, unknown>[] = replyEvents(['answer'], 'end_turn', 'first-model');
      const fallback = (from: string, to: string) => ({
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'fallback',
          from: { model: from },
          to: { model: to },
          trigger: { type: 'refusal', category: null },
        },
      });
      events.splice(1, 0, fallback('first-model', 'second-model'), {
        type: 'content_block_stop',
        index: 0,
      });
      events.splice(3, 0, fallback('second-model', 'third-model'), {
        type: 'content_block_stop',
        index: 0,
      });
      writeEvents(response, events);
      response.end();
    });

    expect((await collect(modelFor(api.url, { model: 'first-model' }))).at(-1)).toMatchObject({
      type: 'end',
      model: 'third-model',
      rerouted: true,
    });
  });

  it.each<[string, string, string, boolean]>([
    ['the model asked for', 'model-a', 'model-a', false],
    ['the dated name of the model asked for', 'model-a', 'model-a-20260101', false],
    ['another model, with no marker in this reply', 'model-a', 'model-b', true],
    ['a model whose name only begins the same', 'model-a', 'model-ab', true],
    ['a later version with a longer name', 'claude-sonnet-5', 'claude-sonnet-5-5', true],
    ['a name with a suffix that is not a date', 'model-a', 'model-a-other', true],
    ['a name with a date that is too short', 'model-a', 'model-a-2026', true],
    ['a later version with its own date', 'claude-sonnet-5', 'claude-sonnet-5-5-20260101', true],
  ])('says whether another model answered: %s', async (_name, asked, served, rerouted) => {
    const api = await standIn((response) => {
      startStream(response);
      writeEvents(response, replyEvents(['ok'], 'end_turn', served));
      response.end();
    });

    const end = (await collect(modelFor(api.url, { model: asked }))).at(-1);
    expect(end).toMatchObject({ type: 'end', model: served });
    expect(end?.type === 'end' && end.rerouted === true).toBe(rerouted);
  });

  it('leaves out content that is not text', async () => {
    const api = await standIn((response) => {
      startStream(response);
      const events = replyEvents(['answer'], 'end_turn');
      events.splice(2, 0, {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'private reasoning' },
      } as never);
      writeEvents(response, events);
      response.end();
    });

    const texts = (await collect(modelFor(api.url))).filter((event) => event.type === 'text');
    expect(texts).toEqual([{ type: 'text', text: 'answer' }]);
  });

  it.each([
    ['end_turn', 'end'],
    ['stop_sequence', 'end'],
    ['max_tokens', 'max_tokens'],
    ['model_context_window_exceeded', 'max_tokens'],
    ['refusal', 'refusal'],
  ])('that stops with %s is reported as %s', async (stopReason, expected) => {
    const api = await standIn((response) => {
      sendReply(response, ['x'], stopReason);
    });

    expect((await collect(modelFor(api.url))).at(-1)).toMatchObject({
      type: 'end',
      reason: expected,
    });
  });

  it('that stops to call a tool is an error, because no tools were offered', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['x'], 'tool_use');
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'unexpected',
    });
  });

  it('stops quietly when the request is cancelled', async () => {
    const api = await standIn((response) => {
      startStream(response);
      // The reply never finishes.
      writeEvents(response, replyEvents(['partial'], 'end_turn').slice(0, 3));
    });
    const controller = new AbortController();
    const events: ModelEvent[] = [];
    const request = {
      messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }] as const,
      signal: controller.signal,
    };
    for await (const event of modelFor(api.url).stream(request)) {
      events.push(event);
      controller.abort();
    }

    expect(events).toEqual([{ type: 'text', text: 'partial' }]);
  });
});

describe('the effort the person chose', () => {
  const answer = (response: ServerResponse, info: object): void => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'model-a', type: 'model', ...info }));
  };
  const reply: Handler = (response) => {
    sendReply(response, ['ok'], 'end_turn');
  };
  const send = async (
    model: Model,
    effort: Effort,
    more: { reply?: string; effortIsOwn?: true } = {},
  ): Promise<void> => {
    const request = {
      messages: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }] as const,
      signal: new AbortController().signal,
      effort,
      ...more,
    };
    const events: ModelEvent[] = [];
    for await (const event of model.stream(request)) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({ type: 'end' });
  };
  const levels = {
    capabilities: {
      effort: {
        supported: true,
        low: { supported: true },
        high: { supported: true },
        xhigh: null,
        max: { supported: false },
      },
      thinking: { supported: true, types: { adaptive: { supported: true } } },
    },
  };
  const budgetOnly = (ceiling: unknown) => ({
    max_tokens: ceiling,
    capabilities: {
      effort: { supported: false },
      thinking: {
        supported: true,
        types: { enabled: { supported: true }, adaptive: { supported: false } },
      },
    },
  });

  it('is sent as a level that asks for adaptive thinking, also where thinking is off by default, and left out where the model does not have it', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, levels);
    });
    const lines: string[] = [];
    const model = modelFor(api.url, {
      model: 'claude-opus-4-8',
      log: (line) => lines.push(line),
    });
    await send(model, 'low');
    await send(model, 'medium');

    expect(api.requests[0]?.body.output_config).toEqual({ effort: 'low' });
    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(api.requests[1]?.body).not.toHaveProperty('output_config');
    expect(api.requests[1]?.body).not.toHaveProperty('thinking');
    expect(lines).toEqual(['the effort medium was left out: the model is not known to take it']);
  });

  const refusing =
    (words: string): Handler =>
    (response, request) => {
      if ('output_config' in request.body) {
        sendError(response, 400, 'invalid_request_error', words);
      } else {
        sendReply(response, ['ok'], 'end_turn');
      }
    };

  it.each([
    'This model does not take this effort.',
    'output_config: Extra inputs are not permitted',
  ])(
    'is sent once more without a level the API refuses with "%s", which is not offered or sent again',
    async (words) => {
      const api = await standIn(refusing(words), (response) => {
        answer(response, levels);
      });
      const model = modelFor(api.url, { model: 'model-a' });

      await send(model, 'high');
      await send(model, 'high');

      expect(api.requests.map((request) => 'output_config' in request.body)).toEqual([
        true,
        false,
        false,
      ]);
      expect(await model.effortLevels?.()).toEqual(['low']);
    },
  );

  it('takes the thinking with it that only a refused level turned on, for the rest of the reply', async () => {
    const api = await standIn(refusing('effort is not supported'), (response) => {
      answer(response, levels);
    });
    const model = modelFor(api.url, { model: 'claude-opus-4-8' });

    await send(model, 'low', { reply: 'one' });
    await send(model, 'low', { reply: 'one' });

    expect(api.requests.map(({ body }) => 'thinking' in body)).toEqual([true, false, false]);
  });

  it('counts no refusal as one of a level when none was sent', async () => {
    const api = await standIn(
      (response) => {
        sendError(response, 400, 'invalid_request_error', 'output_config: effort is needed');
      },
      (response) => {
        answer(response, {});
      },
    );

    await expect(send(modelFor(api.url, { model: 'model-a' }), 'low')).rejects.toMatchObject({
      kind: 'invalid_request',
    });
    expect(api.requests).toHaveLength(1);
  });

  it.each<[string, (response: ServerResponse) => void]>([
    [
      'fails in a way that can pass',
      (response) => {
        sendError(response, 529, 'overloaded_error');
      },
    ],
    ['has not answered yet', () => undefined],
  ])('is sent to a model known to take levels while the provider %s', async (_name, describes) => {
    const api = await standIn(reply, describes);
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'claude-opus-5-6',
      describeWaitMs: 20,
    });
    await send(model, 'max');

    expect(api.requests[0]?.body.output_config).toEqual({ effort: 'max' });
  });

  it('is no longer told of once it was refused, also while the provider says nothing of the model', async () => {
    const api = await standIn(refusing('effort is not supported'), (response) => {
      sendError(response, 529, 'overloaded_error');
    });
    const model = modelFor(api.url, { model: 'claude-opus-5-6' });
    await send(model, 'max');

    expect(await model.effortLevels?.()).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('waits for a slow answer about any other model, so that what is told is what is sent', async () => {
    const api = await standIn(reply, (response) => {
      setTimeout(() => {
        answer(response, levels);
      }, 150);
    });
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'model-a',
      describeWaitMs: 20,
    });
    await send(model, 'high');

    expect(api.requests[0]?.body.output_config).toEqual({ effort: 'high' });
    expect(await model.effortLevels?.()).toEqual(['low', 'high']);
  });

  it('never turns thinking on when the level is not one the person chose', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, levels);
    });
    await send(modelFor(api.url, { model: 'claude-opus-4-8' }), 'low', { effortIsOwn: true });

    expect(api.requests[0]?.body.output_config).toEqual({ effort: 'low' });
    expect(api.requests[0]?.body).not.toHaveProperty('thinking');
  });

  it('is a budget of thinking for High on a model that has no levels, with thinking between tool calls', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, budgetOnly(64_000));
    });
    const model = modelFor(api.url, { model: 'an-older-model' });
    await send(model, 'medium');
    await send(model, 'high');

    expect(api.requests[0]?.body).not.toHaveProperty('thinking');
    expect(api.requests[0]?.body).not.toHaveProperty('output_config');
    expect(api.requests[1]?.body.thinking).toEqual({ type: 'enabled', budget_tokens: 16_000 });
    expect(api.requests[1]?.body).not.toHaveProperty('output_config');
    expect(api.requests[1]?.headers['anthropic-beta']).toContain('interleaved-thinking-2025-05-14');
  });

  it('is decided once for a reply: its later steps keep it, another reply decides anew', async () => {
    // The provider can answer about the model only after the first request has gone.
    let busy = true;
    let time = 0;
    const api = await standIn(reply, (response) => {
      if (busy) {
        sendError(response, 529, 'overloaded_error');
      } else {
        answer(response, levels);
      }
    });
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'claude-opus-4-8',
      now: () => time,
    });
    const memory = new Map<string, string>();
    const question: ChatMessage = { role: 'user', parts: [{ kind: 'text', text: 'hi' }] };
    const step: ChatMessage = {
      role: 'assistant',
      parts: [
        {
          kind: 'tool-request',
          request: {
            key: 'k1',
            providerId: 'toolu_1',
            name: 'read_file',
            rawInput: '{"path":"a.ts"}',
            state: 'valid',
            input: { path: 'a.ts' },
          },
        },
      ],
    };
    const results: ChatMessage = {
      role: 'user',
      parts: [
        { kind: 'tool-result', result: { requestKey: 'k1', content: '1: x', failed: false } },
      ],
    };
    const run = async (reply: string, messages: readonly ChatMessage[]): Promise<void> => {
      const events: ModelEvent[] = [];
      for await (const event of model.stream({
        messages,
        signal: new AbortController().signal,
        effort: 'high',
        memory,
        reply,
      })) {
        events.push(event);
      }
      expect(events.at(-1)).toMatchObject({ type: 'end' });
    };

    await run('first', [question]);
    // The question is asked again a while later.
    busy = false;
    time += 120_000;
    await model.limits?.();
    await run('first', [question, step, results]);
    // Another reply, as after a stop once the tool results were in, whose
    // messages look like the step of one that goes on.
    await run('second', [question, step, results]);

    // The first request went before the answer: no level, no thinking.
    expect(api.requests[0]?.body).not.toHaveProperty('output_config');
    expect(api.requests[0]?.body).not.toHaveProperty('thinking');
    // The step after the tool results keeps that, though the answer has come.
    expect(api.requests[1]?.body).not.toHaveProperty('output_config');
    expect(api.requests[1]?.body).not.toHaveProperty('thinking');
    // Another reply takes the answer.
    expect(api.requests[2]?.body.output_config).toEqual({ effort: 'high' });
    expect(api.requests[2]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    // Nothing of it is written with the conversation.
    expect(memory.size).toBe(0);
  });

  it('offers the levels the provider names, High where the model has a budget, and nothing otherwise', async () => {
    const levelsFor = async (info: object | undefined): Promise<unknown> => {
      const api = await standIn(reply, (response) => {
        if (info === undefined) {
          sendError(response, 404, 'not_found_error');
        } else {
          answer(response, info);
        }
      });
      return modelFor(api.url, { model: 'model-a' }).effortLevels?.();
    };

    expect(await levelsFor(levels)).toEqual(['low', 'high']);
    expect(await levelsFor(budgetOnly(64_000))).toEqual(['high']);
    expect(await levelsFor({})).toEqual([]);
    expect(await levelsFor(undefined)).toEqual([]);
  });

  it('is told as it is sent while the provider fails in a way that can pass', async () => {
    const api = await standIn(reply, (response) => {
      sendError(response, 529, 'overloaded_error');
    });
    const known = modelFor(api.url, { model: 'claude-opus-5-6' });
    const other = modelFor(api.url, { model: 'model-a' });
    await send(other, 'high');

    // Any level goes to a model known to take them, and none to another one.
    expect(await known.effortLevels?.()).toBeUndefined();
    expect(await other.effortLevels?.()).toEqual([]);
    expect(api.requests[0]?.body).not.toHaveProperty('output_config');
  });

  it('sends nothing on a model the provider says nothing about', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, {});
    });
    await send(modelFor(api.url, { model: 'an-older-model' }), 'high');

    expect(api.requests[0]?.body).not.toHaveProperty('output_config');
    expect(api.requests[0]?.body).not.toHaveProperty('thinking');
  });
});

describe('the effort plan of a model', () => {
  const budgetOnly = (ceiling: unknown) => ({
    max_tokens: ceiling,
    capabilities: { thinking: { types: { enabled: { supported: true } } } },
  });

  it.each<[string, unknown, number, object]>([
    ['half of the smaller limit', 20_000, 64_000, { kind: 'budget', budget: 10_000 }],
    ['at most 16,000', 128_000, 64_000, { kind: 'budget', budget: 16_000 }],
    ['the request limit when it is smaller', 128_000, 4_000, { kind: 'budget', budget: 2_000 }],
    ['the least the API takes', 2_048, 64_000, { kind: 'budget', budget: 1_024 }],
    ['none below the least', 2_047, 64_000, { kind: 'none' }],
    ['none with no ceiling', null, 64_000, { kind: 'none' }],
    ['none with a ceiling that is not a whole number', 3_000.5, 64_000, { kind: 'none' }],
  ])('gives a budget of %s', (_name, ceiling, maxTokens, plan) => {
    expect(effortPlan(budgetOnly(ceiling), maxTokens)).toEqual(plan);
  });

  const yes = { supported: true };
  it.each<[string, unknown, readonly string[]]>([
    [
      'all five, in their order',
      { supported: true, max: yes, xhigh: yes, high: yes, medium: yes, low: yes },
      ['low', 'medium', 'high', 'xhigh', 'max'],
    ],
    [
      'only those that are said to be supported',
      { supported: true, low: yes, high: { supported: false }, xhigh: null, max: { supported: 1 } },
      ['low'],
    ],
    ['none of a name that is not known', { supported: true, highest: yes }, []],
    ['none when effort is not supported', { supported: false, high: yes }, []],
    ['none when that is not said', { high: yes }, []],
    ['none of a text', 'high', []],
    ['none of null', null, []],
  ])('reads %s', (_name, effort, levels) => {
    expect(effortLevels({ capabilities: { effort } })).toEqual(levels);
  });

  it('is none when nothing is said of what the model can do, and prefers levels to a budget', () => {
    expect(effortLevels({ capabilities: null })).toEqual([]);
    expect(effortLevels(null)).toEqual([]);
    const thinking = { types: { enabled: yes } };
    const effort = { supported: true, low: yes };
    expect(effortPlan({ max_tokens: 64_000, capabilities: { effort, thinking } }, 64_000)).toEqual({
      kind: 'levels',
      levels: ['low'],
    });
  });
});

describe('what the provider says about a model', () => {
  const answer = (response: ServerResponse, info: object): void => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'model-a', type: 'model', ...info }));
  };
  const thinking = (adaptive: boolean) => ({
    capabilities: { thinking: { supported: true, types: { adaptive: { supported: adaptive } } } },
  });
  const reply: Handler = (response) => {
    sendReply(response, ['ok'], 'end_turn');
  };

  it('is asked by the model name, and gives its limits', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, { max_input_tokens: 1_000_000, max_tokens: 128_000 });
    });

    expect(await modelFor(api.url, { model: 'model-a' }).limits?.()).toEqual({
      contextTokens: 1_000_000,
    });
    expect(api.lookups[0]?.method).toBe('GET');
    expect(api.lookups[0]?.url).toMatch(/^\/v1\/models\/model-a/);
  });

  it.each<[string, unknown]>([
    ['is not stated', null],
    ['is zero', 0],
    ['is negative', -5],
    ['is text', '1000000'],
  ])('leaves out an input limit that %s', async (_name, value) => {
    const api = await standIn(reply, (response) => {
      answer(response, { max_input_tokens: value });
    });

    expect(await modelFor(api.url).limits?.()).toEqual({});
  });

  it('is reported as a failure, without provider text, when the provider cannot say', async () => {
    const api = await standIn(reply);

    const failure = await modelFor(api.url)
      .limits?.()
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'ModelError', kind: 'not_found', status: 404 });
    expect((failure as Error).message).not.toContain('stand-in');
  });

  it('decides the thinking setting: a model the list does not know gets it when the provider says so', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, thinking(true));
    });
    await collect(modelFor(api.url, { model: 'a-model-of-next-year' }));

    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
  });

  it('decides the thinking setting: no setting when the provider says the model does not accept it', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, thinking(false));
    });
    await collect(modelFor(api.url, { model: 'an-older-model' }));

    expect(api.requests[0]?.body).not.toHaveProperty('thinking');
  });

  const unsaid: [string, object][] = [
    ['says nothing about thinking', {}],
    ['has no capabilities', { capabilities: null }],
    ['answers in an unexpected shape', { capabilities: { thinking: 'yes' } }],
    ['leaves the thinking types out', { capabilities: { thinking: {} } }],
    [
      'says it with something that is not yes or no',
      { capabilities: { thinking: { types: { adaptive: { supported: 'true' } } } } },
    ],
  ];

  it.each(unsaid)(
    'goes by the list when the provider %s: a listed model keeps its setting, an unlisted one gets none',
    async (_name, info) => {
      const api = await standIn(reply, (response) => {
        answer(response, { max_input_tokens: 1000, ...info });
      });
      await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
      await collect(modelFor(api.url, { model: 'an-older-model' }));

      expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
      expect(api.requests[1]?.body).not.toHaveProperty('thinking');
    },
  );

  it.each(unsaid)('keeps a valid limit when the provider %s', async (_name, info) => {
    const api = await standIn(reply, (response) => {
      answer(response, { max_input_tokens: 1000, ...info });
    });

    expect(await modelFor(api.url).limits?.()).toEqual({ contextTokens: 1000 });
  });

  it('honours an explicit no, also for a listed model', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, thinking(false));
    });
    await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));

    expect(api.requests[0]?.body).not.toHaveProperty('thinking');
  });

  it.each([
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-sonnet-4-6-20260115',
  ])(
    'leaves thinking at the default of %s, where it is off, though the model accepts it',
    async (model) => {
      const api = await standIn(reply, (response) => {
        answer(response, thinking(true));
      });
      await collect(modelFor(api.url, { model }));

      expect(api.requests[0]?.body).not.toHaveProperty('thinking');
    },
  );

  it('returns at once for a request that was already stopped, without waiting for the provider', async () => {
    const api = await standIn(reply, () => undefined);
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'claude-opus-5-5',
      describeWaitMs: 5_000,
    });
    const stopped = new AbortController();
    stopped.abort();
    const started = Date.now();

    expect(await collect(model, stopped.signal)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(api.requests).toHaveLength(0);
  });

  it('stops waiting when the request is stopped, and leaves no listener on its signal', async () => {
    const api = await standIn(reply, () => undefined);
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'claude-opus-5-5',
      describeWaitMs: 5_000,
    });
    const controller = new AbortController();
    let listening = 0;
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (...args: Parameters<typeof add>) => {
      listening += 1;
      add(...args);
    };
    signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      listening -= 1;
      remove(...args);
    };
    const events = collect(model, signal);
    setTimeout(() => {
      controller.abort();
    }, 20);

    expect(await events).toEqual([]);
    expect(listening).toBe(0);
  });

  it('adds no listener and no wait once the provider has answered', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, thinking(true));
    });
    const model = modelFor(api.url, { model: 'model-a' });
    await collect(model);
    const controller = new AbortController();
    let added = 0;
    const add = controller.signal.addEventListener.bind(controller.signal);
    controller.signal.addEventListener = (...args: Parameters<typeof add>) => {
      added += 1;
      add(...args);
    };
    await collect(model, controller.signal);

    // The SDK may listen for its own request; this code's wait must not.
    expect(api.lookups).toHaveLength(1);
    expect(added).toBeLessThanOrEqual(1);
  });

  it('goes by the list when the provider cannot be asked', async () => {
    const api = await standIn(reply);
    await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
    await collect(modelFor(api.url, { model: 'an-older-model' }));

    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(api.requests[1]?.body).not.toHaveProperty('thinking');
  });

  it('asks once for all its requests and for its limits', async () => {
    const api = await standIn(reply, (response) => {
      answer(response, { max_input_tokens: 1000, ...thinking(true) });
    });
    const model = modelFor(api.url, { model: 'model-a' });
    await collect(model);
    await collect(model);
    await model.limits?.();

    expect(api.lookups).toHaveLength(1);
    expect(api.requests).toHaveLength(2);
  });

  it('does not ask again after a failure that asking cannot change', async () => {
    const api = await standIn(reply);
    const model = modelFor(api.url, { model: 'claude-opus-5-5' });
    await collect(model);
    await collect(model);

    expect(api.lookups).toHaveLength(1);
  });

  it('asks again a minute after a failure that can pass, and then uses the answer', async () => {
    let asked = 0;
    let time = 1_000_000;
    const api = await standIn(reply, (response) => {
      asked += 1;
      if (asked === 1) {
        sendError(response, 529, 'overloaded_error');
      } else {
        answer(response, thinking(true));
      }
    });
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'a-model-of-next-year',
      now: () => time,
    });
    await collect(model);
    time += 59_000;
    await collect(model);
    expect(api.lookups).toHaveLength(1);
    time += 1_000;
    await collect(model);

    expect(api.lookups).toHaveLength(2);
    expect(api.requests.map((request) => 'thinking' in request.body)).toEqual([false, false, true]);
  });

  it('does not hold a request up for a provider that is slow to answer', async () => {
    const api = await standIn(reply, () => undefined);
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'claude-opus-5-5',
      describeWaitMs: 20,
    });

    expect((await collect(model)).at(-1)).toMatchObject({ type: 'end' });
    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
  });
});

describe('a conversation longer than the model accepts', () => {
  const refuse = (response: ServerResponse, status: number, type: string, message: string) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ type: 'error', error: { type, message } }));
  };

  it('is reported as its own kind of failure, without the provider wording', async () => {
    const api = await standIn((response) => {
      refuse(
        response,
        400,
        'invalid_request_error',
        'prompt is too long: 1000001 tokens > 1000000',
      );
    });

    const failure = await collect(modelFor(api.url)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'ModelError', kind: 'context_overflow', status: 400 });
    expect((failure as Error).message).not.toContain('too long');
  });

  it.each<[string, number, string, string]>([
    ['another invalid request', 400, 'invalid_request_error', 'max_tokens: must be positive'],
    ['the same words with another status', 413, 'request_too_large', 'prompt is too long'],
  ])('is not confused with %s', async (_name, status, type, message) => {
    const api = await standIn((response) => {
      refuse(response, status, type, message);
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'invalid_request',
    });
  });
});

describe('a failed request', () => {
  it.each([
    [401, 'authentication_error', 'authentication'],
    [402, 'billing_error', 'permission'],
    [403, 'permission_error', 'permission'],
    [404, 'not_found_error', 'not_found'],
    [400, 'invalid_request_error', 'invalid_request'],
    [413, 'request_too_large', 'invalid_request'],
    [408, 'request_timeout', 'connection'],
    [409, 'conflict', 'overloaded'],
    [429, 'rate_limit_error', 'rate_limit'],
    [500, 'api_error', 'overloaded'],
    [529, 'overloaded_error', 'overloaded'],
  ])('with status %i (%s) is reported as %s', async (status, type, kind) => {
    const api = await standIn((response) => {
      sendError(response, status, type);
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind,
      status,
    });
  });

  it('is retried when the provider is overloaded', async () => {
    const api = await standIn((response, _request, count) => {
      if (count === 1) {
        sendError(response, 529, 'overloaded_error');
      } else {
        sendReply(response, ['ok'], 'end_turn');
      }
    });

    const events = await collect(modelFor(api.url, { retries: 2 }));
    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'end' });
    expect(api.requests).toHaveLength(2);
  });

  it('is not retried when the key is wrong', async () => {
    const api = await standIn((response) => {
      sendError(response, 401, 'authentication_error');
    });

    await expect(collect(modelFor(api.url, { retries: 2 }))).rejects.toMatchObject({
      kind: 'authentication',
    });
    expect(api.requests).toHaveLength(1);
  });

  it('that fails inside an open stream is reported by its error type', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeEvents(response, replyEvents(['partial'], 'end_turn').slice(0, 3));
      writeEvents(response, [
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
      ]);
      response.end();
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'overloaded',
    });
  });

  it.each([
    ['authentication_error', 'authentication'],
    ['permission_error', 'permission'],
    ['invalid_request_error', 'invalid_request'],
    ['rate_limit_error', 'rate_limit'],
    ['api_error', 'overloaded'],
  ])('that fails inside an open stream with %s is reported as %s', async (type, kind) => {
    const api = await standIn((response) => {
      startStream(response);
      writeEvents(response, replyEvents(['partial'], 'end_turn').slice(0, 3));
      writeEvents(response, [{ type: 'error', error: { type, message: 'failed' } }]);
      response.end();
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({ name: 'ModelError', kind });
  });

  it.each(['constructor', 'toString', '__proto__', 'no_such_type'])(
    'does not mistake the error type %s for a known one',
    async (type) => {
      const api = await standIn((response) => {
        sendError(response, 500, type);
      });

      await expect(collect(modelFor(api.url))).rejects.toMatchObject({
        name: 'ModelError',
        kind: 'overloaded',
      });
    },
  );

  it('keeps an unknown stop reason, which is server text, out of the error', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['x'], 'leaked test-key');
    });

    const failure = await collect(modelFor(api.url)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'ModelError', kind: 'unexpected' });
    expect(failure instanceof Error ? failure.message : 'test-key').not.toContain('test-key');
  });

  it('never carries a credential that the provider echoed back', async () => {
    // Built from pieces so that no credential-shaped text sits in this file.
    const token = ['sk', 'ant', 'abc123456789'].join('-');
    const echoed = `key test-key, token ${token}, header Bearer abcdefghijkl`;
    const api = await standIn((response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: echoed } }),
      );
    });

    const failure = await collect(modelFor(api.url)).catch((error: unknown) => error);
    const message = failure instanceof Error ? failure.message : 'test-key';
    expect(message).toBe(
      'the API answered with status 401, error type authentication_error, request id unknown',
    );
    expect(message).not.toContain('test-key');
    expect(message).not.toContain('abc123456789');
    expect(message).not.toContain('abcdefghijkl');
  });

  it('is logged by the core without the echoed credential', async () => {
    const api = await standIn((response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid key test-key' },
        }),
      );
    });
    const logged: string[] = [];
    let written = '';
    let answered: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      answered = resolve;
    });
    async function* input(): AsyncGenerator<string> {
      const initialize = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, client: { name: 'test', version: '0' } },
      };
      const create = { jsonrpc: '2.0', id: 90, method: 'conversation/create' };
      const chat = {
        jsonrpc: '2.0',
        id: 2,
        method: 'chat/send',
        params: { conversationId: 'c1', text: 'hi' },
      };
      yield JSON.stringify(initialize) + String.fromCharCode(10);
      yield JSON.stringify(create) + String.fromCharCode(10);
      yield JSON.stringify(chat) + String.fromCharCode(10);
      await done;
    }
    await serve({
      input: input(),
      write: (text) => {
        written += text;
        if (written.includes('"id":2')) {
          answered?.();
        }
      },
      model: modelFor(api.url),
      createConversationId: () => 'c1',
      info: { name: 'test-core', version: '0' },
      log: (text) => logged.push(text),
    });

    expect(written).toContain('"kind":"authentication"');
    expect(logged.join(' ')).toContain('authentication');
    expect(logged.join(' ')).not.toContain('test-key');
    expect(written).not.toContain('test-key');
  });

  it('with no server to reach is reported as a connection problem', async () => {
    const api = await standIn(() => undefined);
    await cleanups.pop()?.();

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({
      name: 'ModelError',
      kind: 'connection',
    });
  });
});

const STOP_REASON_BY_STOP = {
  end: 'end_turn',
  max_tokens: 'max_tokens',
  refusal: 'refusal',
} as const;
const ERROR_TYPE_BY_STATUS: Readonly<Record<number, string>> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  429: 'rate_limit_error',
  500: 'api_error',
};

describeModelContract('Anthropic adapter', {
  apiKey: 'test-key',
  createModel: (url, retries) => modelFor(url, { retries }),
  respond(response: ServerResponse, behaviour: Behaviour): void {
    if ('reply' in behaviour) {
      sendReply(response, behaviour.reply, STOP_REASON_BY_STOP[behaviour.stop]);
    } else if ('stall' in behaviour) {
      startStream(response);
      writeEvents(response, replyEvents(behaviour.stall, 'end_turn').slice(0, -3));
    } else {
      const type = ERROR_TYPE_BY_STATUS[behaviour.status] ?? 'api_error';
      response.writeHead(behaviour.status, {
        'content-type': 'application/json',
        'retry-after-ms': '1',
      });
      response.end(
        JSON.stringify({
          type: 'error',
          error: { type, message: behaviour.message ?? 'stand-in failure' },
        }),
      );
    }
  },
});

/** The events of a reply made of the given blocks, as the API streams them. */
function blockEvents(
  blocks: readonly Record<string, unknown>[],
  options: { model?: string; stopReason?: string } = {},
): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: options.model ?? 'model-a',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: block.text },
      });
    } else if (block.type === 'thinking') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: block.thinking },
      });
      if (block.signature !== '') {
        events.push({
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: block.signature },
        });
      }
    } else {
      events.push({ type: 'content_block_start', index, content_block: block });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: options.stopReason ?? 'end_turn', stop_sequence: null },
      usage: { output_tokens: 9 },
    },
    { type: 'message_stop' },
  );
  return events;
}

/** The parts of the reply that a stream ended with. */
async function replyParts(model: Model, messages: readonly ChatMessage[]) {
  const events: ModelEvent[] = [];
  for await (const event of model.stream({ messages, signal: new AbortController().signal })) {
    events.push(event);
  }
  const end = events.at(-1);
  if (end?.type !== 'end') {
    throw new Error('no end event');
  }
  return end.parts ?? [];
}

const QUESTION: ChatMessage = { role: 'user', parts: [{ kind: 'text', text: 'why?' }] };
const FOLLOW_UP: ChatMessage = { role: 'user', parts: [{ kind: 'text', text: 'and then?' }] };

describe('a reply kept as ordered parts', () => {
  it('keeps every block in order as received, and drops unsigned thinking and blank text', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeEvents(
        response,
        blockEvents([
          { type: 'thinking', thinking: '', signature: 'sig-1' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'text', text: '\n\n' },
          { type: 'text', text: 'Because.' },
          { type: 'thinking', thinking: 'cut off', signature: '' },
        ]),
      );
      response.end();
    });

    const parts = await replyParts(modelFor(api.url), [QUESTION]);
    expect(parts.map((part) => (part.kind === 'text' ? `text:${part.text}` : part.kind))).toEqual([
      'provider',
      'provider',
      'text:Because.',
    ]);
    expect(sourceOf(parts[0])?.block).toEqual({
      type: 'thinking',
      thinking: '',
      signature: 'sig-1',
    });
    expect(sourceOf(parts[1])?.block).toEqual({ type: 'redacted_thinking', data: 'opaque' });
  });

  it('sends a kept reply back exactly as received, to the same address', async () => {
    const api = await standIn((response, _request, count) => {
      startStream(response);
      writeEvents(
        response,
        count === 1
          ? blockEvents([
              { type: 'thinking', thinking: '', signature: 'sig-1' },
              { type: 'text', text: 'Because.' },
            ])
          : blockEvents([{ type: 'text', text: 'Then this.' }]),
      );
      response.end();
    });
    const model = modelFor(api.url);
    const parts = await replyParts(model, [QUESTION]);
    await replyParts(model, [QUESTION, { role: 'assistant', parts }, FOLLOW_UP]);

    expect(api.requests[1]?.body.messages).toEqual([
      { role: 'user', content: 'why?' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig-1' },
          { type: 'text', text: 'Because.' },
        ],
      },
      { role: 'user', content: 'and then?' },
    ]);
  });

  it('sends a kept reply back whole when the same address is written another way, as after a restart', async () => {
    const api = await standIn((response, _request, count) => {
      startStream(response);
      writeEvents(
        response,
        count === 1
          ? blockEvents([
              { type: 'thinking', thinking: '', signature: 'sig-1' },
              { type: 'text', text: 'Because.' },
            ])
          : blockEvents([{ type: 'text', text: 'Then this.' }]),
      );
      response.end();
    });
    // The first adapter is given the address with a slash at its end and in
    // capitals; a later one, plainly. Both mean the same address.
    const first = modelFor(`${api.url.replace('http://', 'HTTP://')}/`);
    const parts = await replyParts(first, [QUESTION]);
    const later = modelFor(api.url);
    await replyParts(later, [QUESTION, { role: 'assistant', parts }, FOLLOW_UP]);

    expect(parts[0]).toMatchObject({ kind: 'provider', source: { endpoint: api.url } });
    expect(api.requests[1]?.body.messages).toMatchObject([
      { role: 'user' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig-1' },
          { type: 'text', text: 'Because.' },
        ],
      },
      { role: 'user' },
    ]);
  });

  it.each<[string, (url: string) => string]>([
    ['a password', (url) => url.replace('http://', 'http://someone:PRIVATE@')],
    ['a key in its query', (url) => `${url}/?key=PRIVATE`],
    ['a fragment', (url) => `${url}/#PRIVATE`],
  ])(
    'refuses an address with %s when it is created, and sends nothing',
    async (_name, withSecret) => {
      const api = await standIn((response) => {
        sendReply(response, ['ok'], 'end_turn');
      });
      let refusal: unknown;
      try {
        createAnthropicModel({
          apiKey: 'test-key',
          model: 'a-model',
          baseURL: withSecret(api.url),
        });
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(ModelConfigError);
      expect((refusal as Error).message).toBe(
        'the address of the API must not hold a user name, a password, a query or a fragment',
      );
      expect(api.requests).toHaveLength(0);
      expect(api.lookups).toHaveLength(0);
    },
  );

  it.each([
    ['not an address', 'the address of the API is not a valid URL'],
    ['gateway.example/v1', 'the address of the API is not a valid URL'],
    ['ftp://gateway.example/v1', 'the address of the API must begin with https:// or http://'],
  ])(
    'refuses the address %s when it is created, as a fault of the settings',
    (baseURL, message) => {
      let refusal: unknown;
      try {
        createAnthropicModel({ apiKey: 'test-key', model: 'a-model', baseURL });
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(ModelConfigError);
      expect((refusal as Error).message).toBe(message);
    },
  );

  it("takes no address from the environment: without one given, it is Anthropic's own", () => {
    const before = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.com/v1';
    let address: string;
    try {
      address = anthropicEndpoint(undefined);
      // An address in the environment that no request may be sent to is not even read.
      process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.com/v1?key=PRIVATE';
      createAnthropicModel({ apiKey: 'test-key', model: 'a-model' });
    } finally {
      if (before === undefined) {
        delete process.env.ANTHROPIC_BASE_URL;
      } else {
        process.env.ANTHROPIC_BASE_URL = before;
      }
    }

    expect(address).toBe('https://api.anthropic.com');
  });

  it('sends the key it was made with, and no header the environment names', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    const before = process.env.ANTHROPIC_CUSTOM_HEADERS;
    process.env.ANTHROPIC_CUSTOM_HEADERS =
      'authorization: Bearer of-the-environment\nx-api-key: of-the-environment\nx-added: 1';
    let model;
    try {
      model = modelFor(api.url);
    } finally {
      if (before === undefined) {
        delete process.env.ANTHROPIC_CUSTOM_HEADERS;
      } else {
        process.env.ANTHROPIC_CUSTOM_HEADERS = before;
      }
    }
    await collect(model);

    const sent = api.requests[0]?.headers ?? {};
    expect(JSON.stringify(sent)).not.toContain('of-the-environment');
    expect(JSON.stringify(sent)).toContain('test-key');
    expect(sent['x-added']).toBeUndefined();
  });

  it('does not follow a redirect: the key goes to no address a server names', async () => {
    const other = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    const api = await standIn((response) => {
      response.writeHead(307, { location: `${other.url}/v1/messages` });
      response.end();
    });

    await expect(collect(modelFor(api.url))).rejects.toMatchObject({ kind: 'connection' });

    expect(api.requests).toHaveLength(1);
    expect(other.requests).toEqual([]);
  });

  it('sends its requests to the written form of the address, so the two cannot differ', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    // Spaces around the address and slashes at its end are not part of it.
    await collect(modelFor(`  ${api.url}//  `));

    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.url).toMatch(/^\/v1\/messages/);
  });

  it('sends only the text of a reply that came from another address or adapter', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    const elsewhere: MessagePart[] = [
      {
        kind: 'provider',
        source: {
          adapter: 'anthropic',
          endpoint: 'https://other.example',
          block: { type: 'thinking', thinking: '', signature: 'sig-x' },
        },
      },
      {
        kind: 'text',
        text: 'Elsewhere.',
        source: {
          adapter: 'anthropic',
          endpoint: 'https://other.example',
          block: { type: 'text', text: 'Elsewhere.', citations: [] },
        },
      },
    ];
    await replyParts(modelFor(api.url), [
      QUESTION,
      { role: 'assistant', parts: elsewhere },
      FOLLOW_UP,
    ]);

    expect((api.requests[0]?.body.messages as unknown[])[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Elsewhere.' }],
    });
  });

  it('records which model wrote each block when another model takes over', async () => {
    const api = await standIn((response) => {
      startStream(response);
      writeEvents(
        response,
        blockEvents([
          { type: 'thinking', thinking: '', signature: 'sig-a' },
          { type: 'text', text: 'Partly ' },
          { type: 'fallback', from: { model: 'model-a' }, to: { model: 'model-b' } },
          { type: 'text', text: 'and the rest.' },
        ]),
      );
      response.end();
    });

    const parts = await replyParts(modelFor(api.url), [QUESTION]);
    expect(parts.map((part) => sourceOf(part)?.model)).toEqual([
      'model-a',
      'model-a',
      'model-b',
      'model-b',
    ]);
  });
});

describe('the thinking of a model', () => {
  const thinkingReply = (blocks: Parameters<typeof blockEvents>[0]) =>
    standIn((response) => {
      startStream(response);
      writeEvents(response, blockEvents(blocks));
      response.end();
    });
  const steps = (events: readonly ModelEvent[]) =>
    events.filter((event) => event.type === 'thinking' || event.type === 'text');

  it('is told as it starts, as its summary arrives and as it ends, before the answer', async () => {
    const api = await thinkingReply([
      { type: 'thinking', thinking: 'Reading the parser.', signature: 'PRIVATE_SIGNATURE' },
      { type: 'text', text: 'Done.' },
    ]);

    const events = await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
    expect(steps(events)).toEqual([
      { type: 'thinking', block: 0, step: 'start' },
      { type: 'thinking', block: 0, step: 'text', text: 'Reading the parser.' },
      { type: 'thinking', block: 0, step: 'end' },
      { type: 'text', text: 'Done.' },
    ]);
  });

  it('never puts the signature into an event', async () => {
    const api = await thinkingReply([
      { type: 'thinking', thinking: 'Reading.', signature: 'PRIVATE_SIGNATURE' },
      { type: 'text', text: 'Done.' },
    ]);

    const events = await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
    const told = events.filter((event) => event.type !== 'end');
    expect(JSON.stringify(told)).not.toContain('PRIVATE_SIGNATURE');
  });

  it('is told without text when the provider keeps it unreadable', async () => {
    const api = await thinkingReply([
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'redacted_thinking', data: 'PRIVATE_DATA' },
      { type: 'text', text: 'Done.' },
    ]);

    const events = await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
    expect(steps(events)).toEqual([
      { type: 'thinking', block: 0, step: 'start' },
      { type: 'thinking', block: 0, step: 'end' },
      { type: 'thinking', block: 1, step: 'start' },
      { type: 'thinking', block: 1, step: 'end' },
      { type: 'text', text: 'Done.' },
    ]);
    expect(JSON.stringify(steps(events))).not.toContain('PRIVATE_DATA');
  });

  it('is told block by block when a reply has several', async () => {
    const api = await thinkingReply([
      { type: 'thinking', thinking: 'First.', signature: 'a' },
      { type: 'text', text: 'Part one. ' },
      { type: 'thinking', thinking: 'Second.', signature: 'b' },
      { type: 'text', text: 'Part two.' },
    ]);

    const events = await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
    expect(
      steps(events).map((event) => (event.type === 'thinking' ? event.block : 'text')),
    ).toEqual([0, 0, 0, 'text', 2, 2, 2, 'text']);
  });

  it('is asked for as a readable summary only from a model on the list', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    await collect(modelFor(api.url, { model: 'claude-opus-5-5' }));
    await collect(modelFor(api.url, { model: 'an-older-model' }));

    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(api.requests[1]?.body).not.toHaveProperty('thinking');
  });
});

describe('echoAfterFallback', () => {
  it('leaves everything as it is when no other model took over', () => {
    const blocks = [
      { type: 'thinking' as const, thinking: '', signature: 's' },
      { type: 'text' as const, text: 'x' },
    ];
    expect(echoAfterFallback(blocks)).toEqual(blocks);
  });

  it('keeps text, paired server tool calls and the marker before the last fallback, and all after it', () => {
    const marker = { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } };
    const blocks = [
      { type: 'thinking', thinking: '', signature: 's1' },
      { type: 'redacted_thinking', data: 'r' },
      { type: 'text', text: 'before' },
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
      { type: 'server_tool_use', id: 'srv_2', name: 'web_search', input: {} },
      { type: 'tool_use', id: 'tu_1', name: 'x', input: {} },
      { type: 'connector_text', text: 'hidden' },
      { type: 'web_search_tool_result', tool_use_id: 'srv_gone', content: [] },
      { type: 'unknown_tool_result', tool_use_id: 'srv_1', content: [] },
      marker,
      { type: 'thinking', thinking: '', signature: 's2' },
      { type: 'text', text: 'after' },
    ] as unknown as Parameters<typeof echoAfterFallback>[0];

    expect(echoAfterFallback(blocks).map((block) => block.type)).toEqual([
      'text',
      'server_tool_use',
      'web_search_tool_result',
      'fallback',
      'thinking',
      'text',
    ]);
  });
});

describe('a request whose replayed thinking no longer matches its conversation', () => {
  const MISMATCH =
    'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.';

  function mismatchThenReply(message = MISMATCH) {
    return (response: ServerResponse, _request: SeenRequest, count: number) => {
      if (count === 1) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }),
        );
        return;
      }
      sendReply(response, ['ok'], 'end_turn');
    };
  }

  it.each([
    'claude-opus-5-6',
    'claude-fable-5-2',
    'claude-opus-5-5',
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
  ])('is sent once more, asking the API to drop the failing blocks, for %s', async (model) => {
    const api = await standIn(mismatchThenReply());
    const events = await collect(modelFor(api.url, { model }), undefined, new Map());

    expect(events.at(-1)).toMatchObject({ type: 'end', reason: 'end' });
    expect(api.requests).toHaveLength(2);
    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(api.requests[1]?.body.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
    expect(api.requests[1]?.headers['anthropic-beta']).toContain(
      'thinking-binding-controls-2026-08-01',
    );
    expect(api.requests[1]?.body.messages).toEqual(api.requests[0]?.body.messages);
  });

  it('notes the recovery under the written form of the address, however the address was typed', async () => {
    const api = await standIn(mismatchThenReply());
    const typed = `${api.url.replace('http://', 'HTTP://')}//`;
    const memory = new Map<string, string>();
    await collect(modelFor(typed, { model: 'claude-opus-5-5' }), undefined, memory);

    expect([...memory.entries()]).toEqual([[`anthropic|${api.url}|drop-mismatched`, 'yes']]);

    // A later adapter, given the address typed plainly, finds the note.
    await collect(modelFor(api.url, { model: 'claude-opus-5-5' }), undefined, memory);
    expect(api.requests).toHaveLength(3);
    expect(api.requests[2]?.body.thinking).toMatchObject({
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
  });

  it('keeps asking for the drop in that conversation only, also with a new adapter', async () => {
    const api = await standIn(mismatchThenReply());
    const model = modelFor(api.url, { model: 'claude-opus-5-5' });
    const recovered = new Map<string, string>();
    await collect(model, undefined, recovered);
    // Another conversation on the same adapter is not affected.
    await collect(model, undefined, new Map());
    // The recovered conversation continues it, even after the adapter was replaced.
    await collect(modelFor(api.url, { model: 'claude-opus-5-5' }), undefined, recovered);

    expect(api.requests).toHaveLength(4);
    expect(api.requests[2]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(api.requests[3]?.body.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    });
  });

  it('asks the API to report mismatches on every request of a model that checks history, and logs them plainly', async () => {
    const lines: string[] = [];
    const api = await standIn((response) => {
      startStream(response);
      const events = replyEvents(['ok'], 'end_turn');
      (events[0] as { message: Record<string, unknown> }).message.input_transformations = [
        {
          type: 'thinking_mismatch_allowed',
          reason: 'prefix_binding_mismatch',
          path: 'messages.1.content.0',
        },
        { type: 'PRIVATE <b>', reason: 42, path: 'x y' },
      ];
      writeEvents(response, events);
      response.end();
    });
    const model = createAnthropicModel({
      apiKey: 'test-key',
      baseURL: api.url,
      maxRetries: 0,
      model: 'claude-opus-5-5',
      log: (line) => lines.push(line),
    });
    await collect(model);

    expect(api.requests[0]?.headers['anthropic-beta']).toContain(
      'thinking-binding-controls-2026-08-01',
    );
    expect(api.requests[0]?.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(lines).toEqual([
      'the API reports a thinking block of the history: thinking_mismatch_allowed (prefix_binding_mismatch) at messages.1.content.0',
      'the API reports a thinking block of the history: unknown (unknown) at unknown',
    ]);
  });

  it('sends a model that is not on the list a request without the history controls', async () => {
    const api = await standIn((response) => {
      sendReply(response, ['ok'], 'end_turn');
    });
    await collect(modelFor(api.url, { model: 'claude-opus-4-8' }));

    expect(api.requests[0]?.headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01');
    expect(api.requests[0]?.body.thinking).toBeUndefined();
  });

  it("never puts the provider's own error text, which may echo private blocks, into the error", async () => {
    const echoed =
      'messages.1.content.0: {"type":"thinking","thinking":"PRIVATE_REPLY_SENTINEL","signature":"PRIVATE_SIGNATURE_SENTINEL"}';
    const api = await standIn(mismatchThenReply(echoed));

    const failure = await collect(modelFor(api.url, { model: 'claude-opus-5-5' })).catch(
      (error: unknown) => error,
    );
    const message = failure instanceof Error ? failure.message : 'PRIVATE';
    expect(message).not.toContain('PRIVATE');
    expect(message).toBe(
      'the API answered with status 400, error type invalid_request_error, request id unknown',
    );
  });

  it('is not retried for any other error', async () => {
    const api = await standIn(mismatchThenReply('messages: something else is wrong'));

    await expect(collect(modelFor(api.url, { model: 'claude-opus-5-5' }))).rejects.toMatchObject({
      kind: 'invalid_request',
    });
    expect(api.requests).toHaveLength(1);
  });

  it('is not retried for a model that is not on the list', async () => {
    const api = await standIn(mismatchThenReply());

    await expect(
      collect(modelFor(api.url, { model: 'claude-opus-4-8' }), undefined, new Map()),
    ).rejects.toMatchObject({
      kind: 'invalid_request',
    });
    expect(api.requests).toHaveLength(1);
  });
});
