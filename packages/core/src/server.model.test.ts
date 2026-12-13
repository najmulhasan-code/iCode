import {
  CoreErrorCode,
  ErrorCode,
  type Message,
  PROTOCOL_VERSION,
  type SetModelParams,
  isNotification,
  isResponse,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ANTHROPIC_MODEL } from './anthropic.js';
import { createFixedModel } from './fixedModel.js';
import { type ChatMessage, type Model, ModelConfigError, messageText } from './model.js';
import { ModelListError } from './modelList.js';
import { type ServerOptions, serve } from './server.js';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, client: { name: 'test', version: '0' } },
};
const CREATE = { jsonrpc: '2.0', id: 90, method: 'conversation/create' };
const chat = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'chat/send',
  params: { conversationId: 'c1', text: 'hi' },
});
const setModel = (id: number, params: unknown) => ({
  jsonrpc: '2.0',
  id,
  method: 'model/set',
  params,
});
const KEY = 'the-test-credential';

/**
 * Sends the requests one after another, each once the one before has been
 * answered, then disconnects.
 */
async function exchange(
  options: Pick<ServerOptions, 'model' | 'createModel' | 'listModels'>,
  requests: readonly { readonly id: number; readonly [field: string]: unknown }[],
) {
  const received: Message[] = [];
  const logged: string[] = [];
  let written = '';
  let wake: (() => void) | undefined;
  const answered = (id: number) =>
    received.some((message) => isResponse(message) && message.id === id);

  async function* input(): AsyncGenerator<string> {
    for (const request of requests) {
      yield `${JSON.stringify(request)}\n`;
      while (!answered(request.id)) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  }
  await serve({
    ...options,
    input: input(),
    createConversationId: () => 'c1',
    write: (text) => {
      written += text;
      for (const line of text.split('\n')) {
        if (line !== '') {
          received.push(parseMessage(line));
        }
      }
      wake?.();
    },
    info: { name: 'test-core', version: '0' },
    log: (text) => logged.push(text),
  });
  return {
    written,
    logged,
    response: (id: number) => received.find((message) => isResponse(message) && message.id === id),
    reply: () =>
      received
        .filter(isNotification)
        .map((message) => (message.params as { text: string }).text)
        .join(''),
  };
}

/** A factory that records what it was asked for and answers with the provider's name. */
function recordingFactory() {
  const calls: SetModelParams[] = [];
  const createModel = (params: SetModelParams): Model => {
    calls.push(params);
    return createFixedModel([`reply from ${params.provider}`]);
  };
  return { calls, createModel };
}

describe('model/set', () => {
  it('chooses the model that later chat requests use', async () => {
    const factory = recordingFactory();
    const params = { provider: 'anthropic', apiKey: KEY, model: 'some-model' };
    const run = await exchange(factory, [INITIALIZE, CREATE, setModel(2, params), chat(3)]);

    expect(run.response(2)).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
    expect(factory.calls).toEqual([params]);
    expect(run.reply()).toBe('reply from anthropic');
    expect(run.response(3)).toMatchObject({ result: { stopReason: 'end' } });
  });

  it('can be sent again to switch to another model', async () => {
    const factory = recordingFactory();
    const run = await exchange(factory, [
      INITIALIZE,
      CREATE,
      setModel(2, { provider: 'anthropic', apiKey: KEY }),
      chat(3),
      setModel(4, { provider: 'openai-compatible', apiKey: KEY, model: 'm' }),
      chat(5),
    ]);

    expect(run.reply()).toBe('reply from anthropicreply from openai-compatible');
  });

  it('tells a model that goes on from replies of another model so, once, by name', async () => {
    // Each model keeps the last user message it was sent. "quiet" ends
    // without a reply, so its turns are not kept; "rerouting" has its reply
    // written by "stand-in", as a provider names it.
    const seen: string[] = [];
    const createModel = (params: SetModelParams): Model => ({
      async *stream(request) {
        await Promise.resolve();
        const last: ChatMessage | undefined = request.messages.at(-1);
        seen.push(`${params.model ?? 'unnamed'}: ${last === undefined ? '' : messageText(last)}`);
        if (params.model === 'quiet') {
          yield { type: 'end', reason: 'end' };
          return;
        }
        yield { type: 'text', text: 'ok' };
        if (params.model === 'rerouting') {
          yield { type: 'end', reason: 'end', model: 'stand-in', rerouted: true };
          return;
        }
        yield { type: 'end', reason: 'end' };
      },
    });
    const note = (before: string, now?: string) =>
      `[The model was changed. The assistant replies since the last change, or since the start when there was none, were written by another model, "${before}", and so were the tool calls in them.${now === undefined ? '' : ` You are "${now}".`}]\n\nhi`;
    const a = { provider: 'anthropic', apiKey: KEY, model: 'model-a' };
    const b = { provider: 'openai-compatible', apiKey: KEY, model: 'model-b' };
    const local = {
      provider: 'openai-compatible',
      apiKey: KEY,
      baseUrl: 'http://127.0.0.1:1234/v1',
    };
    await exchange({ createModel }, [
      INITIALIZE,
      CREATE,
      setModel(2, a),
      chat(3),
      setModel(4, b),
      chat(5),
      chat(6),
      setModel(7, a),
      chat(8),
      // The same model through another server: nothing to tell.
      setModel(9, { ...local, model: 'model-a' }),
      chat(10),
      // A turn that is not kept tells the note again, and a return to the
      // model of the last kept reply tells nothing.
      setModel(11, { ...b, model: 'quiet' }),
      chat(12),
      chat(13),
      setModel(14, a),
      chat(15),
      // A reply another model took over counts as written by that model.
      setModel(16, { ...b, model: 'rerouting' }),
      chat(17),
      chat(18),
      // A model without a name is not named; Anthropic's is its default.
      setModel(19, local),
      chat(20),
      setModel(21, { provider: 'anthropic', apiKey: KEY }),
      chat(22),
    ]);

    expect(seen).toEqual([
      'model-a: hi',
      `model-b: ${note('model-a', 'model-b')}`,
      'model-b: hi',
      `model-a: ${note('model-b', 'model-a')}`,
      'model-a: hi',
      `quiet: ${note('model-a', 'quiet')}`,
      `quiet: ${note('model-a', 'quiet')}`,
      'model-a: hi',
      `rerouting: ${note('model-a', 'rerouting')}`,
      `rerouting: ${note('stand-in', 'rerouting')}`,
      `unnamed: ${note('stand-in')}`,
      `unnamed: [The model was changed. The assistant replies since the last change, or since the start when there was none, were written by another model, and so were the tool calls in them. You are "${DEFAULT_ANTHROPIC_MODEL}".]\n\nhi`,
    ]);
  });

  it('tells a chosen model that the replies before were written by the model it was given', async () => {
    const seen: string[] = [];
    const createModel = (): Model => ({
      async *stream(request) {
        await Promise.resolve();
        const last: ChatMessage | undefined = request.messages.at(-1);
        seen.push(last === undefined ? '' : messageText(last));
        yield { type: 'text', text: 'ok' };
        yield { type: 'end', reason: 'end' };
      },
    });
    await exchange({ model: createFixedModel(['given']), createModel }, [
      INITIALIZE,
      CREATE,
      chat(2),
      setModel(3, { provider: 'anthropic', apiKey: KEY, model: 'model-a' }),
      chat(4),
    ]);

    expect(seen).toEqual([
      '[The model was changed. The assistant replies since the last change, or since the start when there was none, were written by another model, and so were the tool calls in them. You are "model-a".]\n\nhi',
    ]);
  });

  it.each([
    ['no key', { provider: 'anthropic' }],
    ['an empty key', { provider: 'anthropic', apiKey: '' }],
    ['an unknown provider', { provider: 'someone-else', apiKey: KEY }],
    ['a model that is not text', { provider: 'anthropic', apiKey: KEY, model: 5 }],
    ['an empty address', { provider: 'anthropic', apiKey: KEY, baseUrl: '' }],
    ['no params', undefined],
  ])('refuses %s', async (_name, params) => {
    const factory = recordingFactory();
    const run = await exchange(factory, [INITIALIZE, setModel(2, params)]);

    expect(run.response(2)).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    expect(factory.calls).toHaveLength(0);
  });

  it('passes on the reason when the parameters do not fit the provider', async () => {
    const createModel = (): Model => {
      throw new ModelConfigError('this provider needs a model name');
    };
    const run = await exchange({ createModel }, [
      INITIALIZE,
      setModel(2, { provider: 'openai-compatible', apiKey: KEY }),
    ]);

    expect(run.response(2)).toMatchObject({
      error: { code: ErrorCode.InvalidParams, message: 'this provider needs a model name' },
    });
  });

  it.each([
    ['an error', (params: unknown) => new Error(JSON.stringify(params))],
    ['a string', (params: unknown) => JSON.stringify(params)],
  ])(
    'hides an unexpected failure thrown as %s, which may hold the key',
    async (_name, toThrown) => {
      const createModel = (params: unknown): Model => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw toThrown(params);
      };
      const run = await exchange({ createModel }, [
        INITIALIZE,
        setModel(2, { provider: 'anthropic', apiKey: KEY }),
      ]);

      expect(run.response(2)).toMatchObject({
        error: { code: ErrorCode.InternalError, message: 'the model could not be set up' },
      });
      expect(run.written).not.toContain(KEY);
      expect(run.logged.join(' ')).not.toContain(KEY);
    },
  );

  it('is not offered when the core was started without a way to build models', async () => {
    const run = await exchange({ model: createFixedModel(['x']) }, [
      INITIALIZE,
      setModel(2, { provider: 'anthropic', apiKey: KEY }),
    ]);

    expect(run.response(2)).toMatchObject({ error: { code: ErrorCode.MethodNotFound } });
  });

  it('is refused before initialize', async () => {
    const factory = recordingFactory();
    const run = await exchange(factory, [setModel(1, { provider: 'anthropic', apiKey: KEY })]);

    expect(run.response(1)).toMatchObject({ error: { code: CoreErrorCode.NotInitialized } });
    expect(factory.calls).toHaveLength(0);
  });

  it('never writes the key to the client or to the log', async () => {
    const factory = recordingFactory();
    const run = await exchange(factory, [
      INITIALIZE,
      setModel(2, { provider: 'anthropic', apiKey: KEY }),
      setModel(3, { provider: 'nobody', apiKey: KEY }),
      CREATE,
      chat(4),
    ]);

    expect(run.written).not.toContain(KEY);
    expect(run.logged.join(' ')).not.toContain(KEY);
  });
});

describe('model/effort', () => {
  const ask = (id: number) => ({ jsonrpc: '2.0', id, method: 'model/effort' });

  it('tells the choices of the model in use, and none before a model is set or for one that has none', async () => {
    const withChoices: Model = {
      ...createFixedModel(['ok']),
      effortChoices: () => Promise.resolve('medium-high'),
    };
    const failing: Model = {
      ...createFixedModel(['ok']),
      effortChoices: () => Promise.reject(new Error('the provider could not be asked')),
    };
    const made = [withChoices, createFixedModel(['ok']), failing];
    const run = await exchange({ createModel: () => made.shift() ?? createFixedModel([]) }, [
      INITIALIZE,
      ask(2),
      setModel(3, { provider: 'anthropic', apiKey: KEY }),
      ask(4),
      setModel(5, { provider: 'anthropic', apiKey: KEY }),
      ask(6),
      setModel(7, { provider: 'anthropic', apiKey: KEY }),
      ask(8),
    ]);

    expect([2, 4, 6, 8].map((id) => run.response(id))).toEqual([
      { jsonrpc: '2.0', id: 2, result: { choices: 'none' } },
      { jsonrpc: '2.0', id: 4, result: { choices: 'medium-high' } },
      { jsonrpc: '2.0', id: 6, result: { choices: 'none' } },
      { jsonrpc: '2.0', id: 8, result: { choices: 'none' } },
    ]);
  });
});

describe('chat/send', () => {
  it('is refused until a model has been chosen', async () => {
    const run = await exchange(recordingFactory(), [INITIALIZE, CREATE, chat(2)]);

    expect(run.response(2)).toMatchObject({ error: { code: CoreErrorCode.ModelNotSet } });
  });
});

describe('model/list', () => {
  const list = (id: number, params: unknown) => ({
    jsonrpc: '2.0',
    id,
    method: 'model/list',
    params,
  });

  it('answers with what the provider lists, and writes the key nowhere', async () => {
    const asked: unknown[] = [];
    const { response, written, logged } = await exchange(
      {
        listModels: (params) => {
          asked.push(params);
          return Promise.resolve({ models: [{ id: 'm1', name: 'M one' }], default: 'm1' });
        },
      },
      [INITIALIZE, list(2, { provider: 'anthropic', apiKey: KEY })],
    );

    expect(response(2)).toMatchObject({
      result: { models: [{ id: 'm1', name: 'M one' }], default: 'm1' },
    });
    expect(asked).toEqual([{ provider: 'anthropic', apiKey: KEY }]);
    expect(written).not.toContain(KEY);
    expect(logged.join(' ')).not.toContain(KEY);
  });

  it('refuses parameters that are not a provider and a key, or that name a model', async () => {
    const { response } = await exchange({ listModels: () => Promise.resolve({ models: [] }) }, [
      INITIALIZE,
      list(2, { provider: 'anthropic' }),
      list(3, { provider: 'anthropic', apiKey: KEY, model: 'm' }),
    ]);

    expect(response(2)).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    expect(response(3)).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
  });

  it('passes on why the provider did not list, and nothing of any other failure', async () => {
    let call = 0;
    const { response, written } = await exchange(
      {
        listModels: () => {
          call += 1;
          return Promise.reject(
            call === 1
              ? new ModelListError('the provider rejected the API key')
              : new Error(`failed with ${KEY}`),
          );
        },
      },
      [
        INITIALIZE,
        list(2, { provider: 'anthropic', apiKey: KEY }),
        list(3, { provider: 'anthropic', apiKey: KEY }),
      ],
    );

    expect(response(2)).toMatchObject({
      error: { code: CoreErrorCode.ModelsNotListed, message: 'the provider rejected the API key' },
    });
    expect(response(3)).toMatchObject({ error: { code: ErrorCode.InternalError } });
    expect(written).not.toContain(KEY);
  });

  it('is not offered by a core that cannot list', async () => {
    const { response } = await exchange({}, [
      INITIALIZE,
      list(2, { provider: 'anthropic', apiKey: KEY }),
    ]);

    expect(response(2)).toMatchObject({ error: { code: ErrorCode.MethodNotFound } });
  });

  /** A core that is sent messages when the test says so, and is disconnected by it. */
  function connect(listModels: NonNullable<ServerOptions['listModels']>) {
    const received: Message[] = [];
    const lines: string[] = [];
    let closed = false;
    let wakeInput: (() => void) | undefined;
    let wakeTest: (() => void) | undefined;
    async function* input(): AsyncGenerator<string> {
      for (;;) {
        const line = lines.shift();
        if (line !== undefined) {
          yield line;
        } else if (closed) {
          return;
        } else {
          await new Promise<void>((resolve) => {
            wakeInput = resolve;
          });
        }
      }
    }
    const done = serve({
      listModels,
      input: input(),
      write: (text) => {
        for (const line of text.split('\n')) {
          if (line !== '') {
            received.push(parseMessage(line));
          }
        }
        wakeTest?.();
      },
      info: { name: 'test-core', version: '0' },
      log: () => undefined,
    });
    const send = (message: unknown): void => {
      lines.push(`${JSON.stringify(message)}\n`);
      wakeInput?.();
    };
    const response = async (id: number): Promise<Message> => {
      for (;;) {
        const found = received.find((message) => isResponse(message) && message.id === id);
        if (found !== undefined) {
          return found;
        }
        await new Promise<void>((resolve) => {
          wakeTest = resolve;
        });
      }
    };
    const close = (): Promise<void> => {
      closed = true;
      wakeInput?.();
      return done;
    };
    return { send, response, close };
  }

  /** A list that ends only when it is told to, as a provider that never answers. */
  function endless() {
    const signals: AbortSignal[] = [];
    let wake: (() => void) | undefined;
    const listModels: NonNullable<ServerOptions['listModels']> = (_params, signal) => {
      signals.push(signal);
      wake?.();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new ModelListError('listing the models was stopped'));
        });
      });
    };
    const begun = async (count: number): Promise<void> => {
      while (signals.length < count) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    };
    return { listModels, signals, begun };
  }

  it('is stopped by a cancel of its request', async () => {
    const { listModels, signals, begun } = endless();
    const core = connect(listModels);
    core.send(INITIALIZE);
    await core.response(1);

    core.send(list(2, { provider: 'anthropic', apiKey: KEY }));
    await begun(1);
    core.send({ jsonrpc: '2.0', method: '$/cancel', params: { id: 2 } });

    expect(await core.response(2)).toMatchObject({
      error: { code: CoreErrorCode.ModelsNotListed, message: 'listing the models was stopped' },
    });
    expect(signals[0]?.aborted).toBe(true);
    await core.close();
  });

  it('is ended by a list that is asked for after it', async () => {
    const { listModels, signals, begun } = endless();
    const core = connect(listModels);
    core.send(INITIALIZE);
    await core.response(1);

    core.send(list(2, { provider: 'anthropic', apiKey: KEY }));
    await begun(1);
    core.send(list(3, { provider: 'anthropic', apiKey: KEY }));
    await begun(2);

    expect(await core.response(2)).toMatchObject({
      error: { code: CoreErrorCode.ModelsNotListed },
    });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    await core.close();
    expect(signals[1]?.aborted).toBe(true);
  });

  it('is stopped when the client disconnects, and the core then ends', async () => {
    const { listModels, signals, begun } = endless();
    const core = connect(listModels);
    core.send(INITIALIZE);
    await core.response(1);
    core.send(list(2, { provider: 'anthropic', apiKey: KEY }));
    await begun(1);

    const from = Date.now();
    await core.close();

    expect(signals[0]?.aborted).toBe(true);
    // Well before the time the end would wait for work that does not stop.
    expect(Date.now() - from).toBeLessThan(2500);
  });

  it('refuses the id of a list that is still running', async () => {
    const { listModels, signals, begun } = endless();
    const core = connect(listModels);
    core.send(INITIALIZE);
    await core.response(1);
    core.send(list(2, { provider: 'anthropic', apiKey: KEY }));
    await begun(1);

    core.send(list(2, { provider: 'anthropic', apiKey: KEY }));

    expect(await core.response(2)).toMatchObject({
      error: { code: CoreErrorCode.RequestInProgress },
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await core.close();
  });
});
