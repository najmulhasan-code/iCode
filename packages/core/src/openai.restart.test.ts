import { describe, expect, it, vi } from 'vitest';
import { runTurn } from './agentLoop.js';
import { type ChatMessage, type Model, type ModelEvent, textMessage } from './model.js';
import { type OpenAICompatibleModelOptions, createOpenAICompatibleModel } from './openai.js';

interface Sent {
  readonly role: string;
  readonly [field: string]: unknown;
}

/** A service that thinks before each reply, in place of the network. */
function service(refuses: (sent: readonly Sent[]) => string | undefined) {
  const requests: (readonly Sent[])[] = [];
  const network: typeof fetch = (_input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '{}';
    const sent = (JSON.parse(body) as { messages: Sent[] }).messages;
    requests.push(sent);
    const message = refuses(sent);
    if (message !== undefined) {
      return Promise.resolve(Response.json({ error: { message } }, { status: 400 }));
    }
    const lines = [
      { delta: { reasoning_content: 'Think.' } },
      { delta: { content: 'One ' } },
      { delta: { content: 'two.' } },
      { delta: {}, finish_reason: 'stop' },
    ].map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
    return Promise.resolve(
      new Response(`${lines.join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
  };
  return { requests, network };
}

/** Goes on only with a chat that has the thinking of every earlier reply. */
const strict = () =>
  service((sent) =>
    sent.some((one) => one.role === 'assistant' && !('reasoning_content' in one))
      ? 'The field `reasoning_content` is missing from an earlier reply.'
      : undefined,
  );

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

  it('goes on after a reply that was stopped while its answer was written', async () => {
    const { requests, network } = strict();
    const model = createOpenAICompatibleModel(optionsFor(network));
    const stop = new AbortController();
    const told: string[] = [];
    const { end, messages } = await runTurn({
      model,
      tools: [],
      messages: [GO],
      signal: stop.signal,
      onEvent: (event) => {
        if (event.type === 'model') {
          told.push(event.event.type);
          stop.abort();
        }
      },
    });
    await ask(model, [GO, ...messages, AGAIN]);

    expect(end).toEqual({ kind: 'stopped' });
    // What is kept beside the text is no news for the person.
    expect(told).toEqual(['text']);
    expect(requests[1]?.[1]).toEqual({
      role: 'assistant',
      content: 'One ',
      reasoning_content: 'Think.',
    });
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
