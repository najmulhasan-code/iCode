import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import {
  type ChatMessage,
  type Model,
  ModelError,
  type ModelEvent,
  type ModelLimits,
} from './providers/model.js';
import { serve } from './server.js';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, client: { name: 'test', version: '0' } },
};

/** What the model does with one request: the events it yields, then an optional failure. */
interface Script {
  readonly events: readonly ModelEvent[];
  readonly failure?: Error;
  /** Waits here after the events until the request is aborted. */
  readonly hang?: boolean;
}

const say = (...pieces: string[]): ModelEvent[] => pieces.map((text) => ({ type: 'text', text }));
const END: ModelEvent = { type: 'end', reason: 'end' };

/**
 * A core with a model that follows one script per request and records the
 * messages each request carried. Requests are sent one after another.
 */
function connect(
  scripts: readonly Script[],
  limits?: () => Promise<ModelLimits>,
  now?: () => number,
  elapsed?: () => number,
) {
  const seen: (readonly ChatMessage[])[] = [];
  const model: Model = {
    ...(limits === undefined ? {} : { limits }),
    async *stream(request) {
      const script = scripts[seen.length];
      seen.push(request.messages);
      if (script === undefined) {
        throw new Error('the test has no script for this request');
      }
      for (const event of script.events) {
        await Promise.resolve();
        yield event;
      }
      if (script.hang === true) {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => {
            resolve();
          });
        });
      }
      if (script.failure !== undefined) {
        throw script.failure;
      }
    },
  };
  return { seen, ...connectModel(model, elapsed, now) };
}

/** A core with the given model, and what a test needs to talk to it. */
function connectModel(model: Model, elapsed?: () => number, now?: () => number) {
  const received: Message[] = [];
  const waiters: (() => void)[] = [];
  const pending: string[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let created = 0;
  let nextId = 2;
  async function* input(): AsyncGenerator<string> {
    for (;;) {
      const next = pending.shift();
      if (next !== undefined) {
        yield next;
      } else if (ended) {
        return;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  }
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
    createConversationId: () => {
      created += 1;
      return `c${String(created)}`;
    },
    info: { name: 'test-core', version: '0' },
    log: () => undefined,
    ...(now === undefined ? {} : { now }),
    ...(elapsed === undefined ? {} : { elapsed }),
  });
  const send = (message: object): void => {
    pending.push(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    wake?.();
  };
  const response = async (id: number): Promise<Message> => {
    for (;;) {
      const found = received.find((message) => isResponse(message) && message.id === id);
      if (found !== undefined) {
        return found;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  send(INITIALIZE);
  return {
    received,
    send,
    response,
    /** Sends a request and waits for its answer. */
    async request(method: string, params?: object): Promise<Message> {
      const id = nextId;
      nextId += 1;
      send({ id, method, params });
      return response(id);
    },
    /** Sends a chat message without waiting. Returns the id of the request. */
    start(conversationId: string, text: string): number {
      const id = nextId;
      nextId += 1;
      send({ id, method: 'chat/send', params: { conversationId, text } });
      return id;
    },
    async end(): Promise<void> {
      ended = true;
      wake?.();
      await closed;
    },
  };
}

describe('conversation/create', () => {
  it('answers with a new id each time', async () => {
    const client = connect([]);

    expect(await client.request('conversation/create')).toMatchObject({
      result: { conversationId: 'c1' },
    });
    expect(await client.request('conversation/create')).toMatchObject({
      result: { conversationId: 'c2' },
    });
    await client.end();
  });

  it('names conversations with random ids when none are supplied', async () => {
    let written = '';
    async function* input(): AsyncGenerator<string> {
      await Promise.resolve();
      yield `${JSON.stringify(INITIALIZE)}\n`;
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'conversation/create' })}\n`;
      yield `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'conversation/create' })}\n`;
    }
    await serve({
      input: input(),
      write: (text) => {
        written += text;
      },
      info: { name: 'test-core', version: '0' },
    });
    const ids = written
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => parseMessage(line))
      .flatMap((message) =>
        'result' in message ? [(message.result as { conversationId?: string }).conversationId] : [],
      )
      .filter((id) => id !== undefined);

    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe('a conversation', () => {
  it('sends every kept turn with each new message', async () => {
    const client = connect([
      { events: [...say('One', '.'), END] },
      { events: [...say('Two.'), END] },
      { events: [END] },
    ]);
    await client.request('conversation/create');
    await client.request('chat/send', { conversationId: 'c1', text: 'first' });
    await client.request('chat/send', { conversationId: 'c1', text: 'second' });
    await client.request('chat/send', { conversationId: 'c1', text: 'third' });

    expect(client.seen[2]).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'One.' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'second' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'Two.' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'third' }] },
    ]);
    await client.end();
  });

  it('is kept apart from other conversations', async () => {
    const client = connect([
      { events: [...say('A.'), END] },
      { events: [...say('B.'), END] },
      { events: [END] },
    ]);
    await client.request('conversation/create');
    await client.request('conversation/create');
    await client.request('chat/send', { conversationId: 'c1', text: 'to the first' });
    await client.request('chat/send', { conversationId: 'c2', text: 'to the second' });
    await client.request('chat/send', { conversationId: 'c1', text: 'again' });

    expect(client.seen[1]).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'to the second' }] },
    ]);
    expect(client.seen[2]).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'to the first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'A.' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'again' }] },
    ]);
    await client.end();
  });

  it('keeps a reply that reached the output limit', async () => {
    const client = connect([
      { events: [...say('Half a'), { type: 'end', reason: 'max_tokens' }] },
      { events: [END] },
    ]);
    await client.request('conversation/create');
    await client.request('chat/send', { conversationId: 'c1', text: 'first' });
    await client.request('chat/send', { conversationId: 'c1', text: 'go on' });

    expect(client.seen[1]).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'Half a' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'go on' }] },
    ]);
    await client.end();
  });

  it('keeps the reply as the parts the model returned, provider blocks included', async () => {
    const thinking = {
      kind: 'provider' as const,
      source: {
        adapter: 'stand-in',
        endpoint: 'here',
        block: { type: 'thinking', signature: 's' },
      },
    };
    const parts = [thinking, { kind: 'text' as const, text: 'One.' }];
    const client = connect([
      { events: [...say('One.'), { type: 'end', reason: 'end', parts }] },
      { events: [END] },
    ]);
    await client.request('conversation/create');
    await client.request('chat/send', { conversationId: 'c1', text: 'first' });
    await client.request('chat/send', { conversationId: 'c1', text: 'second' });

    expect(client.seen[1]?.[1]).toEqual({ role: 'assistant', parts });
    await client.end();
  });

  it('keeps nothing of a reply whose parts have no text', async () => {
    const thinking = {
      kind: 'provider' as const,
      source: {
        adapter: 'stand-in',
        endpoint: 'here',
        block: { type: 'thinking', signature: 's' },
      },
    };
    const client = connect([
      { events: [{ type: 'end', reason: 'end', parts: [thinking] }] },
      { events: [END] },
    ]);
    await client.request('conversation/create');
    await client.request('chat/send', { conversationId: 'c1', text: 'first' });
    await client.request('chat/send', { conversationId: 'c1', text: 'again' });

    expect(client.seen[1]).toEqual([{ role: 'user', parts: [{ kind: 'text', text: 'again' }] }]);
    await client.end();
  });

  it('keeps what was written of a reply the user stopped', async () => {
    const client = connect([{ events: say('Partly'), hang: true }, { events: [END] }]);
    await client.request('conversation/create');
    const id = client.start('c1', 'first');
    while (!client.received.some((message) => 'method' in message)) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    client.send({ method: '$/cancel', params: { id } });
    expect(await client.response(id)).toMatchObject({ result: { stopReason: 'cancelled' } });
    await client.request('chat/send', { conversationId: 'c1', text: 'go on' });

    expect(client.seen[1]).toEqual([
      { role: 'user', parts: [{ kind: 'text', text: 'first' }] },
      { role: 'assistant', parts: [{ kind: 'text', text: 'Partly' }] },
      { role: 'user', parts: [{ kind: 'text', text: 'go on' }] },
    ]);
    await client.end();
  });

  it.each<[string, Script, object]>([
    [
      'failed',
      { events: say('Partly'), failure: new ModelError('overloaded', 'detail', 529) },
      { error: { code: CoreErrorCode.ModelRequestFailed } },
    ],
    [
      'was declined',
      { events: [...say('I'), { type: 'end', reason: 'refusal' }] },
      { result: { stopReason: 'refusal' } },
    ],
    ['ended without any text', { events: [END] }, { result: { stopReason: 'end' } }],
    [
      'was stopped before any text',
      { events: [], hang: true },
      { result: { stopReason: 'cancelled' } },
    ],
  ])('keeps nothing of a turn that %s', async (name, script, answer) => {
    const client = connect([script, { events: [END] }]);
    await client.request('conversation/create');
    const id = client.start('c1', 'first');
    if (name === 'was stopped before any text') {
      while (client.seen.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      client.send({ method: '$/cancel', params: { id } });
    }
    expect(await client.response(id)).toMatchObject(answer);
    await client.request('chat/send', { conversationId: 'c1', text: 'second' });

    expect(client.seen[1]).toEqual([{ role: 'user', parts: [{ kind: 'text', text: 'second' }] }]);
    await client.end();
  });

  it('takes one message at a time, and the next as soon as the reply has been answered', async () => {
    const client = connect([{ events: say('Partly'), hang: true }, { events: [END] }]);
    await client.request('conversation/create');
    const first = client.start('c1', 'first');
    const early = client.start('c1', 'too early');

    expect(await client.response(early)).toMatchObject({
      error: { code: CoreErrorCode.ConversationBusy },
    });
    client.send({ method: '$/cancel', params: { id: first } });
    await client.response(first);
    expect(await client.request('chat/send', { conversationId: 'c1', text: 'now' })).toMatchObject({
      result: { stopReason: 'end' },
    });
    expect(client.seen).toHaveLength(2);
    await client.end();
  });
});

describe('chat/close', () => {
  it('lets go of a conversation once nothing works in it, and answers for one it does not know', async () => {
    const client = connect([{ events: say('Partly'), hang: true }]);
    await client.request('conversation/create');
    const first = client.start('c1', 'first');

    expect(await client.request('chat/close', { conversationId: 'c1' })).toMatchObject({
      error: { code: CoreErrorCode.ConversationBusy },
    });
    client.send({ method: '$/cancel', params: { id: first } });
    await client.response(first);
    expect(await client.request('chat/close', { conversationId: 'c1' })).toMatchObject({
      result: {},
    });
    expect(
      await client.request('chat/send', { conversationId: 'c1', text: 'again' }),
    ).toMatchObject({
      error: { code: CoreErrorCode.UnknownConversation },
    });
    expect(await client.request('chat/close', { conversationId: 'c1' })).toMatchObject({
      result: {},
    });
    expect(await client.request('chat/close', {})).toMatchObject({
      error: { code: ErrorCode.InvalidParams },
    });
    await client.end();
  });
});

describe('the thinking of a model', () => {
  const thinking = (block: number, step: 'start' | 'end'): ModelEvent => ({
    type: 'thinking',
    block,
    step,
  });
  const summary = (block: number, text: string): ModelEvent => ({
    type: 'thinking',
    block,
    step: 'text',
    text,
  });
  const told = (client: ReturnType<typeof connect>) =>
    client.received
      .filter((message) => 'method' in message && message.method === 'chat/thinking')
      .map((message) => (message as { params: unknown }).params);

  it('is passed on in order, naming the request, before the reply is answered', async () => {
    const client = connect([
      {
        events: [
          thinking(0, 'start'),
          summary(0, 'Reading '),
          summary(0, 'the parser.'),
          thinking(0, 'end'),
          ...say('Done.'),
          END,
        ],
      },
    ]);
    await client.request('conversation/create');
    const id = client.start('c1', 'hi');
    await client.response(id);

    expect(told(client)).toEqual([
      { requestId: id, block: 0, step: 'start' },
      { requestId: id, block: 0, step: 'text', text: 'Reading ' },
      { requestId: id, block: 0, step: 'text', text: 'the parser.' },
      { requestId: id, block: 0, step: 'end', elapsedMs: expect.any(Number) as number },
    ]);
    await client.end();
  });

  it('is passed on only where it fits: a block starts once, and gets nothing before its start or after its end', async () => {
    const client = connect([
      {
        events: [
          summary(5, 'no start'),
          thinking(5, 'end'),
          thinking(0, 'start'),
          thinking(0, 'start'),
          thinking(0, 'end'),
          summary(0, 'late'),
          thinking(0, 'end'),
          // A block that has ended is not opened again.
          thinking(0, 'start'),
          summary(0, 'again'),
          thinking(0, 'end'),
          ...say('Done.'),
          END,
        ],
      },
    ]);
    await client.request('conversation/create');
    const id = client.start('c1', 'hi');
    const answer = await client.response(id);

    expect(told(client).map((step) => (step as { step: string }).step)).toEqual(['start', 'end']);
    expect((answer as { result: { thinking: unknown } }).result.thinking).toEqual([
      { summary: '', elapsedMs: expect.any(Number) as number },
    ]);
    await client.end();
  });

  it('is not part of what the conversation keeps or sends as text', async () => {
    const client = connect([
      { events: [thinking(0, 'start'), summary(0, 'Private musing.'), ...say('Done.'), END] },
      { events: [END] },
    ]);
    await client.request('conversation/create');
    await client.request('chat/send', { conversationId: 'c1', text: 'hi' });
    await client.request('chat/send', { conversationId: 'c1', text: 'again' });

    expect(JSON.stringify(client.seen[1])).not.toContain('Private musing.');
    await client.end();
  });

  it('can be left open by a reply that is stopped, which still gets its one answer', async () => {
    const client = connect([{ events: [thinking(0, 'start'), summary(0, 'Still ')], hang: true }]);
    await client.request('conversation/create');
    const id = client.start('c1', 'hi');
    while (told(client).length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    client.send({ method: '$/cancel', params: { id } });

    expect(await client.response(id)).toMatchObject({ result: { stopReason: 'cancelled' } });
    expect(told(client).at(-1)).toMatchObject({ step: 'text' });
    await client.end();
  });
});

describe('what the core measures about a request', () => {
  /** A clock the test moves. Each event of a script can move it first. */
  function timed(events: readonly (ModelEvent | number)[], extra: Partial<Script> = {}) {
    const clock = { at: 50_000 };
    const steps: ModelEvent[] = [];
    const jumps: number[] = [];
    let pending = 0;
    for (const item of events) {
      if (typeof item === 'number') {
        pending += item;
      } else {
        steps.push(item);
        jumps.push(pending);
        pending = 0;
      }
    }
    let index = 0;
    const model: Model = {
      async *stream(request) {
        for (const event of steps) {
          await Promise.resolve();
          clock.at += jumps[index] ?? 0;
          index += 1;
          yield event;
        }
        clock.at += pending;
        if (extra.hang === true) {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => {
              resolve();
            });
          });
        }
        if (extra.failure !== undefined) {
          throw extra.failure;
        }
      },
    };
    return { clock, model };
  }
  const start = (block: number): ModelEvent => ({ type: 'thinking', block, step: 'start' });
  const stop = (block: number): ModelEvent => ({ type: 'thinking', block, step: 'end' });
  const words = (block: number, text: string): ModelEvent => ({
    type: 'thinking',
    block,
    step: 'text',
    text,
  });

  it('tells how long the request took and how long each stretch of thinking took', async () => {
    const { clock, model } = timed([
      1_000,
      start(0),
      words(0, 'Reading.'),
      9_400.7,
      stop(0),
      ...say('Part one. '),
      start(2),
      2_000,
      stop(2),
      ...say('Part two.'),
      500,
      END,
    ]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    expect(await client.request('chat/send', { conversationId: 'c1', text: 'hi' })).toMatchObject({
      result: {
        stopReason: 'end',
        elapsedMs: 12_900,
        thinking: [
          { summary: 'Reading.', elapsedMs: 9_400 },
          { summary: '', elapsedMs: 2_000 },
        ],
      },
    });
    // Each end step tells the time of its own block, which the answer repeats.
    const ends = client.received
      .filter((message) => 'method' in message && message.method === 'chat/thinking')
      .map((message) => (message as { params: { step: string; elapsedMs?: number } }).params)
      .filter((step) => step.step === 'end')
      .map((step) => step.elapsedMs);
    expect(ends).toEqual([9_400, 2_000]);
    await client.end();
  });

  it('tells no thinking for a reply without any', async () => {
    const { clock, model } = timed([...say('ok'), 300, END]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    const answer = await client.request('chat/send', { conversationId: 'c1', text: 'hi' });
    expect(answer).toMatchObject({ result: { elapsedMs: 300 } });
    expect((answer as { result: object }).result).not.toHaveProperty('thinking');
    await client.end();
  });

  it('adds the time the client says the person had already waited, when that can be right', async () => {
    const { clock, model } = timed([...say('ok'), 300, END, ...say('ok'), 300, END]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');
    const send = { conversationId: 'c1', text: 'hi' };

    expect(await client.request('chat/send', { ...send, waitedMs: 2_500 })).toMatchObject({
      result: { elapsedMs: 2_800 },
    });
    await client.end();
  });

  it('believes a wait of at most ten minutes', async () => {
    const { clock, model } = timed([...say('ok'), 300, END]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    expect(
      await client.request('chat/send', { conversationId: 'c1', text: 'hi', waitedMs: 86_400_000 }),
    ).toMatchObject({ result: { elapsedMs: 600_300 } });
    await client.end();
  });

  it.each([-1, 1.5, '2500'])('counts a wait of %s as nothing', async (waitedMs) => {
    const { clock, model } = timed([...say('ok'), 300, END]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    expect(
      await client.request('chat/send', { conversationId: 'c1', text: 'hi', waitedMs }),
    ).toMatchObject({ result: { elapsedMs: 300 } });
    await client.end();
  });

  it('ends a stretch of thinking that was open when the reply was stopped, with its time', async () => {
    const { clock, model } = timed([400, start(0), words(0, 'Still ')], { hang: true });
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');
    const id = client.start('c1', 'hi');
    // Until the piece of the summary has been passed on, whatever the machine's speed.
    const summarised = () =>
      client.received.some(
        (message) =>
          'method' in message &&
          message.method === 'chat/thinking' &&
          (message.params as { step?: string }).step === 'text',
      );
    while (!summarised()) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    clock.at += 6_000;
    client.send({ method: '$/cancel', params: { id } });

    expect(await client.response(id)).toMatchObject({
      result: {
        stopReason: 'cancelled',
        elapsedMs: 6_400,
        thinking: [{ summary: 'Still ', elapsedMs: 6_000 }],
      },
    });
    await client.end();
  });

  it('tells the same with a failure, so that what was thought before it stays readable', async () => {
    const { clock, model } = timed([500, start(0), words(0, 'Reading.'), 2_000], {
      failure: new ModelError('overloaded', 'detail', 529),
    });
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    expect(await client.request('chat/send', { conversationId: 'c1', text: 'hi' })).toMatchObject({
      error: {
        code: CoreErrorCode.ModelRequestFailed,
        data: {
          kind: 'overloaded',
          elapsedMs: 2_500,
          thinking: [{ summary: 'Reading.', elapsedMs: 2_000 }],
        },
      },
    });
    await client.end();
  });

  it('tells the same with a failure of another kind, such as a reply without an end', async () => {
    const { clock, model } = timed([500, start(0), words(0, 'Reading.'), 2_000]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    expect(await client.request('chat/send', { conversationId: 'c1', text: 'hi' })).toMatchObject({
      error: {
        code: ErrorCode.InternalError,
        data: { elapsedMs: 2_500, thinking: [{ summary: 'Reading.', elapsedMs: 2_000 }] },
      },
    });
    await client.end();
  });

  it('tells the same with a stop that the model resists, when stopping it throws', async () => {
    const clock = { at: 50_000 };
    let asked = 0;
    // A model that starts to think, then never goes on, and throws when told to stop.
    const model: Model = {
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            asked += 1;
            return asked === 1
              ? Promise.resolve({
                  done: false as const,
                  value: { type: 'thinking', block: 0, step: 'start' },
                })
              : new Promise<never>(() => undefined);
          },
          return: () => {
            throw new Error('this model cannot be stopped');
          },
        }),
      }),
    };
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');
    const id = client.start('c1', 'hi');
    const started = () =>
      client.received.some((message) => 'method' in message && message.method === 'chat/thinking');
    while (!started()) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    clock.at += 3_000;
    client.send({ method: '$/cancel', params: { id } });

    expect(await client.response(id)).toMatchObject({
      result: {
        stopReason: 'cancelled',
        elapsedMs: 3_000,
        thinking: [{ summary: '', elapsedMs: 3_000 }],
      },
    });
    // One answer only, however the stop went.
    expect(client.received.filter((message) => 'id' in message && message.id === id)).toHaveLength(
      1,
    );
    await client.end();
  });

  it('never tells a time below zero, whatever the clock does', async () => {
    const { clock, model } = timed([start(0), -5_000, stop(0), ...say('ok'), END]);
    const client = connectModel(model, () => clock.at);
    await client.request('conversation/create');

    expect(await client.request('chat/send', { conversationId: 'c1', text: 'hi' })).toMatchObject({
      result: { elapsedMs: 0, thinking: [{ elapsedMs: 0 }] },
    });
    await client.end();
  });
});

describe('the size of a conversation', () => {
  const counted: ModelEvent = {
    type: 'end',
    reason: 'end',
    usage: { inputTokens: 900, outputTokens: 100 },
  };
  const send = { conversationId: 'c1', text: 'hi' };
  const contextOf = (answer: Message): unknown =>
    (answer as { result?: { context?: unknown } }).result?.context;

  it('is told after a reply, with the limit the provider stated', async () => {
    const client = connect([{ events: [...say('ok'), counted] }], () =>
      Promise.resolve({ contextTokens: 200_000 }),
    );
    await client.request('conversation/create');

    expect(contextOf(await client.request('chat/send', send))).toEqual({
      usedTokens: 1000,
      limitTokens: 200_000,
    });
    await client.end();
  });

  it('is told without a limit when the model has no way to ask for one', async () => {
    const client = connect([{ events: [...say('ok'), counted] }]);
    await client.request('conversation/create');

    expect(contextOf(await client.request('chat/send', send))).toEqual({ usedTokens: 1000 });
    await client.end();
  });

  it('asks for the limits once, and after a passing failure only when a minute has gone by', async () => {
    let asked = 0;
    let time = 1_000_000;
    const reply: Script = { events: [...say('ok'), counted] };
    const client = connect(
      [reply, reply, reply, reply],
      () => {
        asked += 1;
        return asked === 1
          ? Promise.reject(new ModelError('overloaded', 'detail', 529))
          : Promise.resolve({ contextTokens: 200_000 });
      },
      () => time,
    );
    await client.request('conversation/create');

    expect(contextOf(await client.request('chat/send', send))).toEqual({ usedTokens: 1000 });
    time += 59_000;
    expect(contextOf(await client.request('chat/send', send))).toEqual({ usedTokens: 1000 });
    expect(asked).toBe(1);
    time += 1_000;
    expect(contextOf(await client.request('chat/send', send))).toMatchObject({
      limitTokens: 200_000,
    });
    await client.request('chat/send', send);
    expect(asked).toBe(2);
    await client.end();
  });

  it.each(['not_found', 'authentication', 'permission', 'invalid_request', 'unexpected'] as const)(
    'does not ask again after a failure of the kind %s',
    async (kind) => {
      let asked = 0;
      let time = 1_000_000;
      const reply: Script = { events: [...say('ok'), counted] };
      const client = connect(
        [reply, reply],
        () => {
          asked += 1;
          return Promise.reject(new ModelError(kind, 'detail'));
        },
        () => time,
      );
      await client.request('conversation/create');

      await client.request('chat/send', send);
      time += 3_600_000;
      expect(contextOf(await client.request('chat/send', send))).toEqual({ usedTokens: 1000 });
      expect(asked).toBe(1);
      await client.end();
    },
  );

  it('is not told after a reply that was not kept, and the next reply counts afresh', async () => {
    const thinkingOnly: ModelEvent = {
      type: 'end',
      reason: 'max_tokens',
      usage: { inputTokens: 90_000, outputTokens: 10_000 },
    };
    const client = connect([{ events: [thinkingOnly] }, { events: [...say('ok'), counted] }], () =>
      Promise.resolve({ contextTokens: 200_000 }),
    );
    await client.request('conversation/create');

    expect(contextOf(await client.request('chat/send', send))).toBeUndefined();
    expect(contextOf(await client.request('chat/send', send))).toEqual({
      usedTokens: 1000,
      limitTokens: 200_000,
    });
    expect(client.seen[1]).toHaveLength(1);
    await client.end();
  });

  it('is not told after a reply that another model wrote, though its counts are', async () => {
    const elsewhere: ModelEvent = { ...counted, model: 'another-model', rerouted: true };
    const client = connect([{ events: [...say('ok'), elsewhere] }], () =>
      Promise.resolve({ contextTokens: 200_000 }),
    );
    await client.request('conversation/create');

    const answer = await client.request('chat/send', send);
    expect(contextOf(answer)).toBeUndefined();
    expect(answer).toMatchObject({ result: { usage: { inputTokens: 900, outputTokens: 100 } } });
    await client.end();
  });

  it('leaves out a stated limit that cannot be one', async () => {
    const client = connect([{ events: [...say('ok'), counted] }], () =>
      Promise.resolve({ contextTokens: -1 }),
    );
    await client.request('conversation/create');

    expect(contextOf(await client.request('chat/send', send))).toEqual({ usedTokens: 1000 });
    await client.end();
  });

  it.each<[string, ModelEvent]>([
    ['the provider counted nothing', END],
    [
      'the reply was declined',
      { type: 'end', reason: 'refusal', usage: { inputTokens: 900, outputTokens: 100 } },
    ],
  ])('is not told when %s', async (_name, end) => {
    const client = connect([{ events: [...say('ok'), end] }], () =>
      Promise.resolve({ contextTokens: 200_000 }),
    );
    await client.request('conversation/create');

    expect(contextOf(await client.request('chat/send', send))).toBeUndefined();
    await client.end();
  });

  it('is not told for a reply that was stopped', async () => {
    const client = connect([{ events: say('Partly'), hang: true }], () =>
      Promise.resolve({ contextTokens: 200_000 }),
    );
    await client.request('conversation/create');
    const id = client.start('c1', 'first');
    client.send({ method: '$/cancel', params: { id } });

    expect(contextOf(await client.response(id))).toBeUndefined();
    await client.end();
  });
});

describe('chat/send', () => {
  it('answers with the token counts the provider reported', async () => {
    const usage = { inputTokens: 132, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 20 };
    const client = connect([{ events: [...say('ok'), { type: 'end', reason: 'end', usage }] }]);
    await client.request('conversation/create');

    expect(await client.request('chat/send', { conversationId: 'c1', text: 'hi' })).toMatchObject({
      result: { stopReason: 'end', usage },
    });
    await client.end();
  });

  it.each<[string, object, object | undefined]>([
    ['no usage at all', {}, undefined],
    ['an input that is not a count', { usage: { inputTokens: -1, outputTokens: 7 } }, undefined],
    [
      'an output that is not a number',
      { usage: { inputTokens: 5, outputTokens: 'many' } },
      undefined,
    ],
    [
      'a cache count that is not a count',
      { usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 1.5 } },
      undefined,
    ],
    [
      'cache counts larger than the input',
      { usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 3 } },
      undefined,
    ],
    [
      'counts of zero',
      { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } },
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    ],
  ])('tells only real counts after %s', async (_name, extra, expected) => {
    const end = { type: 'end', reason: 'end', ...extra } as ModelEvent;
    const client = connect([{ events: [...say('ok'), end] }]);
    await client.request('conversation/create');

    const answer = await client.request('chat/send', { conversationId: 'c1', text: 'hi' });
    expect(answer).toMatchObject({ result: { stopReason: 'end' } });
    expect((answer as { result: { usage?: object } }).result.usage).toEqual(expected);
    await client.end();
  });

  it('is refused for a conversation that does not exist', async () => {
    const client = connect([]);

    expect(
      await client.request('chat/send', { conversationId: 'nowhere', text: 'hi' }),
    ).toMatchObject({ error: { code: CoreErrorCode.UnknownConversation } });
    expect(client.seen).toHaveLength(0);
    await client.end();
  });

  it.each([
    ['no conversation', { text: 'hi' }],
    ['a conversation that is not text', { conversationId: 5, text: 'hi' }],
    ['no text', { conversationId: 'c1' }],
    ['an empty text', { conversationId: 'c1', text: '' }],
    ['a text of white space', { conversationId: 'c1', text: ' \n\t' }],
  ])('is refused with %s', async (_name, params) => {
    const client = connect([]);
    await client.request('conversation/create');

    expect(await client.request('chat/send', params)).toMatchObject({
      error: { code: ErrorCode.InvalidParams },
    });
    expect(client.seen).toHaveLength(0);
    await client.end();
  });
});
