import { describe, expect, it, vi } from 'vitest';
import { runTurn } from '../loop/agentLoop.js';
import { type ChatMessage, type Model, type ModelEvent, textMessage } from './model.js';
import { type OpenAICompatibleModelOptions, createOpenAICompatibleModel } from './openai.js';

interface Sent {
  readonly role: string;
  readonly [field: string]: unknown;
}

/** One reply of the service, as the pieces of its message. */
const REPLY: readonly object[] = [
  { reasoning_content: 'Think.' },
  { content: 'One ' },
  { content: 'two.' },
];

/** A service that thinks before each reply, in place of the network. */
function service(
  refuses: (sent: readonly Sent[]) => string | undefined,
  reply: readonly object[] = REPLY,
) {
  const requests: (readonly Sent[])[] = [];
  const network: typeof fetch = (_input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '{}';
    const sent = (JSON.parse(body) as { messages: Sent[] }).messages;
    requests.push(sent);
    const message = refuses(sent);
    if (message !== undefined) {
      return Promise.resolve(Response.json({ error: { message } }, { status: 400 }));
    }
    const lines = [...reply.map((delta) => ({ delta })), { delta: {}, finish_reason: 'stop' }].map(
      (choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`,
    );
    return Promise.resolve(
      new Response(`${lines.join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
  };
  return { requests, network };
}

/** Goes on only with a chat that has the thinking of every earlier reply. */
const strict = (reply?: readonly object[]) => service(lacking, reply);
const lacking = (sent: readonly Sent[]): string | undefined =>
  sent.some((one) => one.role === 'assistant' && !('reasoning_content' in one))
    ? 'The field `reasoning_content` is missing from an earlier reply.'
    : undefined;

const optionsFor = (
  network: typeof fetch,
  more: Partial<OpenAICompatibleModelOptions> = {},
): OpenAICompatibleModelOptions => ({
  apiKey: 'test-key',
  model: 'some-model',
  baseURL: 'https://models.example/v1',
  maxRetries: 0,
  fetch: network,
  accountSecret: 'lasting',
  ...more,
});

/** Asks once, and gives the whole chat with the reply, read as from a saved chat. */
async function ask(model: Model, messages: readonly ChatMessage[]): Promise<ChatMessage[]> {
  let end: Extract<ModelEvent, { type: 'end' }> | undefined;
  for await (const event of model.stream({ messages, signal: new AbortController().signal })) {
    end = event.type === 'end' ? event : end;
  }
  const chat = [...messages, { role: 'assistant', parts: end?.parts ?? [] }];
  return JSON.parse(JSON.stringify(chat)) as ChatMessage[];
}

/** The adapter as a core that has just started has it. */
async function restarted(options: OpenAICompatibleModelOptions): Promise<Model> {
  vi.resetModules();
  const fresh = await import('./openai.js');
  return fresh.createOpenAICompatibleModel(options);
}

const GO = textMessage('user', 'Go');
const AGAIN = textMessage('user', 'Again');

describe('a saved chat with a service that wants its thinking back', () => {
  it('goes on after a restart, and holds nothing of the secret or the key', async () => {
    const { requests, network } = strict();
    const saved = await ask(createOpenAICompatibleModel(optionsFor(network)), [GO]);

    await ask(await restarted(optionsFor(network)), [...saved, AGAIN]);

    expect(requests[1]?.[1]).toEqual({
      role: 'assistant',
      content: 'One two.',
      reasoning_content: 'Think.',
    });
    expect(JSON.stringify(saved)).not.toMatch(/lasting|test-key/);
  });

  it.each<[string, Partial<OpenAICompatibleModelOptions>]>([
    ['another key, also in the place of the first', { apiKey: 'another-key' }],
    ['another model', { model: 'another-model' }],
    ['another address', { baseURL: 'https://other.example/v1' }],
    ['another secret, as for a chat saved before there was one', { accountSecret: 'another' }],
  ])('gives none of it to %s, and says that it is missing', async (_name, more) => {
    const { requests, network } = strict();
    const saved = await ask(createOpenAICompatibleModel(optionsFor(network)), [GO]);

    const refused = ask(await restarted(optionsFor(network, more)), [...saved, AGAIN]);

    await expect(refused).rejects.toMatchObject({ kind: 'missing_reasoning', status: 400 });
    expect(JSON.stringify(requests.slice(1))).not.toContain('Think.');
  });

  it('goes on after a reply whose thinking was empty, with the empty field', async () => {
    const { requests, network } = strict([{ reasoning_content: '', content: 'One.' }]);
    const model = createOpenAICompatibleModel(optionsFor(network));

    await ask(model, [...(await ask(model, [GO])), AGAIN]);

    expect(requests[1]?.[1]).toEqual({
      role: 'assistant',
      content: 'One.',
      reasoning_content: '',
    });
  });

  it.each<[string, readonly object[], Sent]>([
    [
      'after its thinking',
      REPLY,
      { role: 'assistant', content: 'One ', reasoning_content: 'Think.' },
    ],
    [
      'with the thinking of the same piece',
      [{ content: 'One ', reasoning_content: 'Think.' }, { content: 'two.' }],
      { role: 'assistant', content: 'One ', reasoning_content: 'Think.' },
    ],
  ])('goes on after a reply that was stopped at its answer, %s', async (_name, reply, kept) => {
    const { requests, network } = strict(reply);
    const model = createOpenAICompatibleModel(optionsFor(network));
    const stop = new AbortController();
    const told: string[] = [];
    const { end, messages } = await runTurn({
      model,
      tools: [],
      messages: [GO],
      signal: stop.signal,
      onEvent: (event) => {
        if (event.type === 'model' && event.event.type === 'text') {
          told.push(event.event.text);
          if (told.join('') === kept.content) {
            stop.abort();
          }
        } else {
          // What is kept beside the text is no news for the person.
          throw new Error('nothing else is told');
        }
      },
    });
    await ask(model, [GO, ...messages, AGAIN]);

    expect(end).toEqual({ kind: 'stopped' });
    expect(requests[1]?.[1]).toEqual(kept);
  });

  it('keeps the thinking that came after the last text of a stopped reply', async () => {
    const stop = new AbortController();
    const pieces = [{ content: 'One ' }, { reasoning_content: 'Think.' }];
    // Each piece is written once the one before was read, and the person stops after the last.
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (stream) => {
          const delta = pieces.shift();
          if (delta === undefined) {
            stop.abort();
            return new Promise(() => undefined);
          }
          const line = `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
          stream.enqueue(new TextEncoder().encode(line));
          return undefined;
        },
      },
      { highWaterMark: 0 },
    );
    const headers = { 'content-type': 'text/event-stream' };
    const { network } = strict();
    const { messages } = await runTurn({
      model: createOpenAICompatibleModel(
        optionsFor(() => Promise.resolve(new Response(body, { headers }))),
      ),
      tools: [],
      messages: [GO],
      signal: stop.signal,
    });

    expect(messages[0]?.parts.at(-1)).toEqual({ kind: 'text', text: 'One ' });
    // A chat without it would be refused.
    await ask(createOpenAICompatibleModel(optionsFor(network)), [GO, ...messages, AGAIN]);
  });

  it('tells once that it keeps the thinking, however many pieces it has', async () => {
    const pieces = Array.from({ length: 200 }, () => [
      { reasoning_content: 'a' },
      { content: 'b' },
    ]).flat();
    const { network } = strict(pieces);
    const model = createOpenAICompatibleModel(optionsFor(network));
    const kept: string[] = [];
    for await (const event of model.stream({
      messages: [GO],
      signal: new AbortController().signal,
    })) {
      if (event.type === 'kept') {
        kept.push(event.type);
      }
    }

    expect(kept).toEqual(['kept']);
  });

  it('is told at once when a whole chat is too long, and is not asked again without its thinking', async () => {
    const { requests, network } = service((sent) =>
      sent.length > 1
        ? (lacking(sent) ?? `maximum context length is 10, not ${JSON.stringify(sent)}`)
        : undefined,
    );
    const model = createOpenAICompatibleModel(optionsFor(network));
    const chat = [...(await ask(model, [GO])), AGAIN];

    const failed: unknown = await ask(model, chat).catch((error: unknown) => error);

    expect(failed).toMatchObject({ kind: 'context_overflow', status: 400 });
    expect(requests).toHaveLength(2);
    expect((failed as Error).message).not.toContain('Think.');
  });

  it('is told why a whole chat was refused, and not that its thinking was missing afterwards', async () => {
    const { requests, network } = service((sent) =>
      sent.length > 1 ? (lacking(sent) ?? `Bad field in ${JSON.stringify(sent)}`) : undefined,
    );
    const model = createOpenAICompatibleModel(optionsFor(network));
    const chat = [...(await ask(model, [GO])), AGAIN];

    const failed: unknown = await ask(model, chat).catch((error: unknown) => error);

    expect(requests).toHaveLength(3);
    expect(failed).toMatchObject({ kind: 'invalid_request', said: undefined });
    expect((failed as Error).message).not.toContain('Think.');
  });

  it('leaves any other refusal in the words of the service', async () => {
    const { network } = service(() => 'Bad temperature.');
    const model = createOpenAICompatibleModel(optionsFor(network));

    await expect(ask(model, [GO, textMessage('assistant', 'ok'), AGAIN])).rejects.toMatchObject({
      kind: 'invalid_request',
      said: 'Bad temperature.',
    });
  });
});
