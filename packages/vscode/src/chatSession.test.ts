import {
  ClientConnection,
  type EffortLevel,
  MAX_APPROVE_SAID,
  type Message,
  type SetModelParams,
  parseMessage,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { ChatError, ChatSession, ConversationLostError } from './chatSession';
import type { CoreSession } from './coreProcess';
import type { ModelSettings } from './settings';

/** A promise the test settles when it chooses to. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Lets everything that is ready to run, run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const KEY = 'the-test-credential';

/**
 * A chat session connected to a core that the test plays. By default the key
 * and the core are available at once.
 */
function setup(
  options: {
    holdKey?: boolean;
    holdCore?: boolean;
    key?: string | undefined;
    elapsed?: () => number;
    level?: (model: SetModelParams) => EffortLevel | undefined;
  } = {},
) {
  const sent: Message[] = [];
  const state: { settings: ModelSettings; generation: number } = {
    settings: { provider: 'anthropic' },
    generation: 1,
  };
  const key = deferred<string | undefined>();
  const core = deferred<undefined>();
  if (options.holdKey !== true) {
    key.resolve('key' in options ? options.key : KEY);
  }
  if (options.holdCore !== true) {
    core.resolve(undefined);
  }
  const holder: { chat?: ChatSession } = {};
  const connection = new ClientConnection({
    write: (text) => {
      sent.push(parseMessage(text.trimEnd()));
    },
    onNotification: (notification) => holder.chat?.handleNotification(notification),
  });
  const chat = new ChatSession({
    core: {
      session: async (): Promise<CoreSession> => {
        await core.promise;
        return { connection, generation: state.generation };
      },
    },
    readModel: async () => {
      const apiKey = await key.promise;
      return apiKey === undefined || apiKey === '' ? undefined : { ...state.settings, apiKey };
    },
    ...(options.elapsed === undefined ? {} : { elapsed: options.elapsed }),
    ...(options.level === undefined ? {} : { level: options.level }),
  });
  holder.chat = chat;
  const fromCore = (message: object): void => {
    connection.receive(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  /** Several messages in one piece, as they arrive when the core writes them together. */
  const fromCoreTogether = (messages: readonly object[]): void => {
    connection.receive(
      messages
        .map(
          (message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}
`,
        )
        .join(''),
    );
  };
  const methods = () => sent.map((message) => ('method' in message ? message.method : 'response'));
  return { chat, sent, state, key, core, fromCore, fromCoreTogether, methods };
}

/**
 * Plays the core while a send prepares: answers the requests that choose the
 * model and begin the conversation, and returns the id of the chat request
 * once it has been sent.
 */
async function prepare(context: ReturnType<typeof setup>): Promise<number> {
  const answered = new Set<unknown>();
  for (;;) {
    await settle();
    const last = context.sent.at(-1);
    if (last === undefined || !('method' in last) || !('id' in last) || answered.has(last.id)) {
      throw new Error('the message was not sent');
    }
    if (last.method === 'chat/send') {
      return last.id as number;
    }
    answered.add(last.id);
    context.fromCore({
      id: last.id,
      result: last.method === 'conversation/create' ? { conversationId: 'c1' } : {},
    });
  }
}

describe('ChatSession', () => {
  it('chooses the model, begins a conversation, sends the message and passes the reply on', async () => {
    const { chat, sent, fromCore } = setup();
    const pieces: string[] = [];
    const reply = chat.send('hello', (piece) => pieces.push(piece));
    await settle();

    expect(sent[0]).toMatchObject({
      method: 'model/set',
      params: { provider: 'anthropic', apiKey: KEY },
    });
    fromCore({ id: 1, result: {} });
    await settle();
    expect(sent[1]).toMatchObject({ id: 2, method: 'conversation/create' });
    fromCore({ id: 2, result: { conversationId: 'c1' } });
    await settle();
    expect(sent[2]).toMatchObject({
      id: 3,
      method: 'chat/send',
      params: { conversationId: 'c1', text: 'hello' },
    });
    fromCore({ method: 'chat/delta', params: { requestId: 3, text: 'Hi' } });
    fromCore({ method: 'chat/delta', params: { requestId: 99, text: 'not mine' } });
    fromCore({ method: 'chat/delta', params: { requestId: 3, text: ' there' } });
    fromCore({ id: 3, result: { stopReason: 'end' } });

    await expect(reply).resolves.toMatchObject({ stopReason: 'end' });
    expect(pieces).toEqual(['Hi', ' there']);
  });

  it('keeps one conversation, and chooses the model again only when something changed', async () => {
    const context = setup();
    const { chat, state, fromCore, methods } = context;
    const run = async (): Promise<void> => {
      const reply = chat.send('hi', () => undefined);
      fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
      await reply;
    };

    await run();
    await run();
    state.settings = { provider: 'anthropic', model: 'another-model' };
    await run();

    expect(methods()).toEqual([
      'model/set',
      'conversation/create',
      'chat/send',
      'chat/send',
      'model/set',
      'chat/send',
    ]);
    const conversations = context.sent
      .filter((message) => 'method' in message && message.method === 'chat/send')
      .map((message) => (message as { params: { conversationId: string } }).params.conversationId);
    expect(conversations).toEqual(['c1', 'c1', 'c1']);
  });

  it('refuses to continue a conversation that a restarted core has lost, and sends nothing', async () => {
    const context = setup();
    const { chat, state, fromCore, methods } = context;
    const first = chat.send('hi', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await first;
    // A core that was started again knows neither the model nor the conversation.
    state.generation = 2;

    const lost = chat.send('and then?', () => undefined);
    await settle();
    fromCore({ id: 4, result: {} });
    await expect(lost).rejects.toBeInstanceOf(ConversationLostError);
    expect(methods().slice(3)).toEqual(['model/set']);

    // It stays refused until a new conversation is begun.
    await expect(chat.send('again', () => undefined)).rejects.toBeInstanceOf(ConversationLostError);
    await chat.setAside();
    const fresh = chat.send('a new start', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await expect(fresh).resolves.toMatchObject({ stopReason: 'end' });
    expect(methods().slice(-2)).toEqual(['conversation/create', 'chat/send']);
  });

  it('refuses in plain words when no key is saved, and sends nothing', async () => {
    const { chat, sent } = setup({ key: undefined });

    const failure = await chat.send('hi', () => undefined).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ChatError);
    expect((failure as Error).message).toContain('No API key is in use');
    expect(sent).toEqual([]);
  });

  it('refuses a second message while a reply is being written', async () => {
    const context = setup();
    const { chat, fromCore } = context;
    const first = chat.send('first', () => undefined);

    await expect(chat.send('second', () => undefined)).rejects.toThrow('still being written');
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await expect(first).resolves.toMatchObject({ stopReason: 'end' });
    // The session is free again afterwards.
    const third = chat.send('third', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await expect(third).resolves.toMatchObject({ stopReason: 'end' });
  });

  it('turns a failed model request into a sentence about its cause', async () => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      error: { code: -32004, message: 'the model request failed', data: { kind: 'rate_limit' } },
    });

    await expect(reply).rejects.toThrow('limiting requests');
  });

  it('adds what the provider said when the core passes it on', async () => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      error: {
        code: -32004,
        message: 'the model request failed',
        data: { kind: 'invalid_request', reason: 'Unsupported parameter: x.' },
      },
    });

    await expect(reply).rejects.toThrow(
      'The provider rejected the request as invalid. The provider said: Unsupported parameter: x.',
    );
  });

  it('says what to do when a service wants thinking that iCode does not have', async () => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      error: { code: -32004, message: 'failed', data: { kind: 'missing_reasoning' } },
    });

    await expect(reply).rejects.toThrow('Start a new chat, or choose a model of another service.');
  });

  it('fails in plain words when the core does not name the conversation', async () => {
    const { chat, fromCore, methods } = setup();
    const reply = chat.send('hi', () => undefined);
    await settle();
    fromCore({ id: 1, result: {} });
    await settle();
    fromCore({ id: 2, result: {} });

    await expect(reply).rejects.toThrow('did not start a conversation');
    expect(methods()).toEqual(['model/set', 'conversation/create']);
  });
});

describe('ChatSession.effortLevels', () => {
  it('sets the model in use as a message would, then asks the core for its levels', async () => {
    const context = setup();
    const levels = context.chat.effortLevels();
    await settle();
    expect(context.sent[0]).toMatchObject({ method: 'model/set', params: { apiKey: KEY } });
    context.fromCore({ id: 1, result: {} });
    await settle();
    expect(context.sent[1]).toMatchObject({ id: 2, method: 'model/effort' });
    context.fromCore({ id: 2, result: { levels: ['high'] } });

    expect(await levels).toEqual(['high']);

    // The model is set already: the next question goes straight to the levels.
    const again = context.chat.effortLevels();
    await settle();
    expect(context.sent[2]).toMatchObject({ id: 3, method: 'model/effort' });
    context.fromCore({ id: 3, result: { levels: ['nonsense'] } });
    expect(await again).toBeUndefined();
  });

  it('lets a message leave before the core has answered about the levels', async () => {
    const context = setup();
    const levels = context.chat.effortLevels();
    await settle();
    context.fromCore({ id: 1, result: {} });
    await settle();
    const reply = context.chat.send('hi', () => undefined);
    await settle();
    // The question is out; the message goes on without waiting for its answer.
    expect(context.methods()).toEqual(['model/set', 'model/effort', 'conversation/create']);
    context.fromCore({ id: 3, result: { conversationId: 'c1' } });
    await settle();
    expect(context.methods().at(-1)).toBe('chat/send');
    context.fromCore({ id: 2, result: { levels: [] } });
    context.fromCore({ id: 4, result: { stopReason: 'end' } });

    expect(await levels).toEqual([]);
    await reply;
  });

  it('has none without a key, and does not know them when the core refuses the question', async () => {
    const noKey = setup({ key: undefined });
    expect(await noKey.chat.effortLevels()).toEqual([]);
    expect(noKey.sent).toEqual([]);

    const context = setup();
    const levels = context.chat.effortLevels();
    await settle();
    context.fromCore({ id: 1, result: {} });
    await settle();
    context.fromCore({ id: 2, error: { code: -32601, message: 'unknown method model/effort' } });
    expect(await levels).toBeUndefined();
  });
});

describe('ChatSession.cancel', () => {
  it('stops a send that is still reading the key, and nothing is sent', async () => {
    const { chat, sent, key } = setup({ holdKey: true });
    const reply = chat.send('hi', () => undefined);
    chat.cancel();
    key.resolve(KEY);

    await expect(reply).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(sent).toEqual([]);
  });

  it('stops a send that is waiting for the core to start, and nothing is sent', async () => {
    const { chat, sent, core } = setup({ holdCore: true });
    const reply = chat.send('hi', () => undefined);
    await settle();
    chat.cancel();
    core.resolve(undefined);

    await expect(reply).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(sent).toEqual([]);
  });

  it('stops a send that is choosing the model, and the message is not sent', async () => {
    const { chat, fromCore, methods } = setup();
    const reply = chat.send('hi', () => undefined);
    await settle();
    chat.cancel();
    fromCore({ id: 1, result: {} });

    await expect(reply).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(methods()).toEqual(['model/set']);
  });

  it('stops a send that is beginning the conversation, which the next send then uses', async () => {
    const context = setup();
    const { chat, fromCore, methods } = context;
    const reply = chat.send('hi', () => undefined);
    await settle();
    fromCore({ id: 1, result: {} });
    await settle();
    chat.cancel();
    fromCore({ id: 2, result: { conversationId: 'c1' } });

    await expect(reply).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(methods()).toEqual(['model/set', 'conversation/create']);

    const next = chat.send('again', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await expect(next).resolves.toMatchObject({ stopReason: 'end' });
    expect(methods()).toEqual(['model/set', 'conversation/create', 'chat/send']);
  });

  it('asks the core to stop a reply that is being written', async () => {
    const context = setup();
    const { chat, sent, fromCore } = context;
    const reply = chat.send('hi', () => undefined);
    const id = await prepare(context);
    chat.cancel();

    expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', method: '$/cancel', params: { id } });
    fromCore({ id, result: { stopReason: 'cancelled' } });
    await expect(reply).resolves.toMatchObject({ stopReason: 'cancelled' });
  });

  it.each<[string, unknown, object]>([
    [
      'passes on the context size the core told',
      { usedTokens: 1000, limitTokens: 200_000 },
      { context: { usedTokens: 1000, limitTokens: 200_000 } },
    ],
    ['passes on a size without a limit', { usedTokens: 1000 }, { context: { usedTokens: 1000 } }],
    [
      'leaves out a limit that cannot be one',
      { usedTokens: 1000, limitTokens: 0 },
      { context: { usedTokens: 1000 } },
    ],
    ['leaves out a size that is not a count', { usedTokens: -1, limitTokens: 200_000 }, {}],
    ['leaves out a size of the wrong shape', 'full', {}],
  ])('%s', async (_name, told, expected) => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      result: { stopReason: 'end', context: told },
    });

    await expect(reply).resolves.toMatchObject({ stopReason: 'end', ...expected });
  });

  it('passes the steps of the thinking on to the request they belong to, and ignores malformed ones', async () => {
    const context = setup();
    const steps: unknown[] = [];
    const reply = context.chat.send(
      'hi',
      () => undefined,
      (step) => steps.push(step),
    );
    const id = await prepare(context);
    const tell = (params: object) => {
      context.fromCore({ method: 'chat/thinking', params });
    };
    tell({ requestId: id, block: 0, step: 'start' });
    tell({ requestId: id, block: 0, step: 'text', text: 'Reading.' });
    tell({ requestId: 999, block: 0, step: 'text', text: 'not mine' });
    tell({ requestId: id, block: -1, step: 'start' });
    tell({ requestId: id, block: 0, step: 'text' });
    tell({ requestId: id, block: 0, step: 'end' });
    tell({ requestId: id, block: 0, step: 'end', elapsedMs: 9_000 });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;

    expect(steps).toEqual([
      { block: 0, step: 'start' },
      { block: 0, step: 'text', text: 'Reading.' },
      { block: 0, step: 'end', elapsedMs: 9_000 },
    ]);
  });

  it('passes the saved chat on to the request it belongs to, and ignores malformed ones', async () => {
    const context = setup();
    const saved: string[] = [];
    const reply = context.chat.send(
      'hi',
      () => undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (chatId) => saved.push(chatId),
    );
    const id = await prepare(context);
    const chatId = 'b'.repeat(32);
    context.fromCore({ method: 'chat/saved', params: { requestId: 999, chatId: 'c'.repeat(32) } });
    context.fromCore({ method: 'chat/saved', params: { requestId: id, chatId: 'not an id' } });
    context.fromCore({ method: 'chat/saved', params: { requestId: id, chatId } });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;

    expect(saved).toEqual([chatId]);
  });

  it('passes the steps of tools on to the request they belong to, and ignores malformed ones', async () => {
    const context = setup();
    const steps: unknown[] = [];
    const reply = context.chat.send(
      'hi',
      () => undefined,
      undefined,
      (step) => steps.push(step),
    );
    const id = await prepare(context);
    const tell = (params: object) => {
      context.fromCore({ method: 'chat/tool', params });
    };
    const start = { call: 0, step: 'start', name: 'read_file', target: 'src/a.ts' };
    const end = { call: 0, step: 'end', name: 'read_file', state: 'succeeded', summary: '3 lines' };
    tell({ requestId: id, ...start });
    tell({ requestId: 999, ...start, call: 5 });
    tell({ requestId: id, ...start, call: -1 });
    tell({ requestId: id, ...start, name: 'not a name' });
    tell({ requestId: id, ...end, state: 'done' });
    tell({ requestId: id, ...end, summary: 'a\nb' });
    tell({ requestId: id, ...end });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;

    expect(steps).toEqual([start, end]);
  });

  it('has the drawings of its reply checked, and passes a corrected one on', async () => {
    const context = setup();
    const corrected: unknown[] = [];
    const drawings = [{ kind: 'mermaid', text: 'flowchart TB\n A[x(' }] as const;
    const problems = [{ drawing: 0, problem: 'unexpected "("', line: 2 }];
    const none = undefined;
    const reply = context.chat.send('hello', () => none, none, none, none, none, none, none, none, {
      check: (asked) => {
        expect(asked).toEqual(drawings);
        return Promise.resolve(problems);
      },
      redrawn: (was, now) => corrected.push([was, now]),
    });
    const id = await prepare(context);
    const now = { kind: 'mermaid', text: 'flowchart TB\n A' };
    context.fromCore({
      method: 'chat/drawings',
      params: { requestId: id, check: 'one', drawings },
    });
    await settle();
    expect(context.sent.at(-1)).toMatchObject({
      method: 'chat/drawn',
      params: { check: 'one', problems },
    });

    context.fromCore({
      method: 'chat/redrawn',
      params: { requestId: id, was: drawings[0], now },
    });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;
    expect(corrected).toEqual([[drawings[0], now]]);
  });

  it('says that no drawing is wrong where nothing draws them', async () => {
    const context = setup();
    const reply = context.chat.send('hello', () => undefined);
    const id = await prepare(context);
    context.fromCore({
      method: 'chat/drawings',
      params: { requestId: id, check: 'one', drawings: [{ kind: 'picture', text: '<svg/>' }] },
    });
    await settle();
    expect(context.sent.at(-1)).toMatchObject({
      method: 'chat/drawn',
      params: { check: 'one', problems: [] },
    });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;
  });

  describe('a change the core asks about', () => {
    const CHANGE = {
      kind: 'edit',
      root: '/work',
      path: 'src/a.ts',
      line: 1,
      before: [],
      removed: ['one'],
      added: ['two'],
      after: [],
      undoable: true,
      guarded: false,
    };
    const APPROVAL = 'a'.repeat(32);
    const asking = (id: number, more: object = {}) => ({
      method: 'chat/approval',
      params: {
        requestId: id,
        call: 0,
        approval: APPROVAL,
        name: 'edit_file',
        change: CHANGE,
        mustAsk: false,
        ...more,
      },
    });
    const answers = (context: ReturnType<typeof setup>) =>
      context.sent.flatMap((message) =>
        'method' in message && message.method === 'chat/approve' ? [message.params] : [],
      );

    it('is decided by the one who sent the message, and the core is answered', async () => {
      const context = setup();
      const asked: unknown[] = [];
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        (question) => {
          asked.push(question);
          return Promise.resolve('accept');
        },
      );
      const id = await prepare(context);

      context.fromCore(asking(id));
      await settle();

      expect(asked).toEqual([{ call: 0, name: 'edit_file', change: CHANGE, mustAsk: false }]);
      expect(answers(context)).toEqual([{ approval: APPROVAL, decision: 'accept' }]);
      context.fromCore({ id, result: { stopReason: 'end' } });
      await reply;
    });

    it('is refused when nothing decides, when deciding fails, and never left waiting', async () => {
      const silent = setup();
      const first = silent.chat.send('hi', () => undefined);
      const firstId = await prepare(silent);
      silent.fromCore(asking(firstId));
      await settle();
      expect(answers(silent)).toEqual([{ approval: APPROVAL, decision: 'refuse' }]);
      silent.fromCore({ id: firstId, result: { stopReason: 'end' } });
      await first;

      for (const failing of [
        () => Promise.reject(new Error('the panel is gone')),
        () => {
          throw new Error('the panel is gone');
        },
      ]) {
        const context = setup();
        const reply = context.chat.send('hi', () => undefined, undefined, undefined, failing);
        const id = await prepare(context);
        context.fromCore(asking(id));
        await settle();
        expect(answers(context)).toEqual([{ approval: APPROVAL, decision: 'refuse' }]);
        context.fromCore({ id, result: { stopReason: 'end' } });
        await reply;
      }
    });

    it('is ignored when it is malformed, or of a request that does not wait', async () => {
      const context = setup();
      const asked: unknown[] = [];
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        (question) => {
          asked.push(question);
          return Promise.resolve('accept');
        },
      );
      const id = await prepare(context);

      context.fromCore(asking(999));
      context.fromCore(asking(id, { approval: 'short' }));
      context.fromCore(asking(id, { change: { ...CHANGE, path: '../a.ts' } }));
      context.fromCore(asking(id, { mustAsk: 'yes' }));
      await settle();

      expect(asked).toEqual([]);
      expect(answers(context)).toEqual([]);
      context.fromCore({ id, result: { stopReason: 'end' } });
      await reply;
    });

    it('passes on that the person must be asked', async () => {
      const context = setup();
      const asked: { mustAsk: boolean }[] = [];
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        (question) => {
          asked.push(question);
          return Promise.resolve('refuse');
        },
      );
      const id = await prepare(context);

      context.fromCore(asking(id, { mustAsk: true }));
      await settle();

      expect(asked.map((question) => question.mustAsk)).toEqual([true]);
      context.fromCore({ id, result: { stopReason: 'end' } });
      await reply;
    });

    it('is refused with what the person wrote in place of a yes, cut to what the core takes', async () => {
      const context = setup();
      const words = 'no, '.repeat(2000);
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        undefined,
        () => Promise.resolve({ said: words }),
      );
      const id = await prepare(context);

      context.fromCore({
        method: 'chat/approval',
        params: {
          requestId: id,
          call: 0,
          approval: APPROVAL,
          name: 'run_command',
          command: { kind: 'command', command: 'npm test', root: '/work' },
          mustAsk: true,
        },
      });
      await settle();

      expect(answers(context)).toEqual([
        { approval: APPROVAL, decision: 'refuse', said: words.slice(0, MAX_APPROVE_SAID) },
      ]);
      context.fromCore({ id, result: { stopReason: 'end' } });
      await reply;
    });

    it('names the files that are not saved, when a command would put them back', async () => {
      const context = setup();
      const unsaved = [{ root: '/work', path: 'a.ts' }];
      const none = undefined;
      const onCommand = () => Promise.resolve({ unsaved });
      const reply = context.chat.send('hi', () => none, none, none, none, onCommand);
      const id = await prepare(context);
      const command = { kind: 'command', command: 'Put back', root: '/work', restores: unsaved };
      const call = { requestId: id, call: 0, approval: APPROVAL, name: 'undo_changes' };

      context.fromCore({ method: 'chat/approval', params: { ...call, command, mustAsk: true } });
      await settle();

      expect(answers(context)).toEqual([{ approval: APPROVAL, decision: 'unsaved', unsaved }]);
      context.fromCore({ id, result: { stopReason: 'end' } });
      await reply;
    });

    it('is refused when what was decided is none of the answers the core takes', async () => {
      const context = setup();
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        () => Promise.resolve('rest' as never),
      );
      const id = await prepare(context);

      context.fromCore(asking(id));
      await settle();

      expect(answers(context)).toEqual([{ approval: APPROVAL, decision: 'refuse' }]);
      context.fromCore({ id, result: { stopReason: 'end' } });
      await reply;
    });

    it('is ignored once its request was answered, and one decided late is refused', async () => {
      const context = setup();
      const asked: unknown[] = [];
      let decide: (answer: 'accept') => void = () => undefined;
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        (question) => {
          asked.push(question);
          return new Promise((resolve) => {
            decide = resolve;
          });
        },
      );
      const id = await prepare(context);
      context.fromCore(asking(id));
      await settle();

      // The reply ends while the change is still being decided, and a
      // second change arrives in the same piece, right behind the answer.
      context.fromCoreTogether([{ id, result: { stopReason: 'end' } }, asking(id)]);
      expect(await reply).toMatchObject({ stopReason: 'end' });
      expect(asked).toHaveLength(1);

      decide('accept');
      await settle();
      const late = context.sent.at(-1);
      if (late === undefined || !('id' in late)) {
        throw new Error('the core was not answered');
      }
      context.fromCore({ id: late.id, error: { code: -32008, message: 'no such change waits' } });
      await settle();
      expect(answers(context)).toEqual([{ approval: APPROVAL, decision: 'refuse' }]);
    });

    it('does not fail the reply when the core no longer knows the change', async () => {
      const context = setup();
      const reply = context.chat.send(
        'hi',
        () => undefined,
        undefined,
        undefined,
        () => Promise.resolve('accept'),
      );
      const id = await prepare(context);
      context.fromCore(asking(id));
      await settle();
      const answer = context.sent.at(-1);
      if (answer === undefined || !('id' in answer)) {
        throw new Error('the core was not answered');
      }

      context.fromCore({ id: answer.id, error: { code: -32008, message: 'no such change waits' } });
      context.fromCore({ id, result: { stopReason: 'end' } });

      expect(await reply).toMatchObject({ stopReason: 'end' });
    });
  });

  it('tells the core how long the person had waited when the message left, rounded down', async () => {
    const clock = { at: 10_000 };
    const context = setup({ holdKey: true, holdCore: true, elapsed: () => clock.at });
    const reply = context.chat.send('hi', () => undefined);
    await settle();
    // Reading the key takes a while, then starting the core. The person waits through both.
    clock.at += 1_000;
    context.key.resolve(KEY);
    await settle();
    clock.at += 2_200.9;
    context.core.resolve(undefined);
    const id = await prepare(context);

    expect(context.sent.at(-1)).toMatchObject({
      method: 'chat/send',
      params: { conversationId: 'c1', text: 'hi', waitedMs: 3_200 },
    });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;
  });

  it('sends the level of the model it goes to, as it was when the message was accepted, and none without one', async () => {
    const chosen: { level: EffortLevel | undefined } = { level: 'xhigh' };
    const asked: unknown[] = [];
    const context = setup({
      holdCore: true,
      level: (model) => {
        asked.push(model);
        return chosen.level;
      },
    });
    const reply = context.chat.send('hi', () => undefined);
    await settle();
    chosen.level = undefined;
    context.core.resolve(undefined);
    const id = await prepare(context);

    expect(asked).toEqual([{ provider: 'anthropic', apiKey: KEY }]);
    expect(context.sent.at(-1)).toMatchObject({ method: 'chat/send', params: { effort: 'xhigh' } });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;

    void context.chat.send('again', () => undefined).catch(() => undefined);
    await settle();
    expect(context.sent.at(-1)).toMatchObject({ method: 'chat/send', params: { text: 'again' } });
    expect(JSON.stringify(context.sent.at(-1))).not.toContain('effort');
  });

  it('tells a wait of nothing when the message left at once, and never one below zero', async () => {
    const clock = { at: 10_000 };
    const context = setup({ holdCore: true, elapsed: () => clock.at });
    const reply = context.chat.send('hi', () => undefined);
    await settle();
    clock.at -= 5_000;
    context.core.resolve(undefined);
    const id = await prepare(context);

    expect(context.sent.at(-1)).toMatchObject({ params: { waitedMs: 0 } });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;
  });

  it('passes on what the core measured, with a reply and with a failure', async () => {
    const context = setup();
    const thinking = [{ summary: 'Reading.', elapsedMs: 9_000 }];
    const first = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      result: { stopReason: 'end', elapsedMs: 14_000, thinking },
    });
    await expect(first).resolves.toMatchObject({ stopReason: 'end', elapsedMs: 14_000, thinking });

    const second = context.chat.send('again', () => undefined);
    await settle();
    const id = (context.sent.at(-1) as { id: number }).id;
    context.fromCore({
      id,
      error: {
        code: -32004,
        message: 'the model request failed',
        data: { kind: 'overloaded', elapsedMs: 2_000, thinking },
      },
    });
    const failure = await second.catch((error: unknown) => error);
    expect(failure).toMatchObject({
      name: 'ChatError',
      message:
        'The provider reported an error on its side. Try again, or choose another model if it keeps happening.',
      timing: { elapsedMs: 2_000, thinking },
    });
  });

  it('carries no timing with a failure the core did not measure', async () => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      error: { code: -32004, message: 'failed', data: { kind: 'overloaded', elapsedMs: -1 } },
    });

    expect(await reply.catch((error: unknown) => error)).toMatchObject({ timing: {} });
  });

  it('passes on what the core measured with a failure of its own, too', async () => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({
      id: await prepare(context),
      error: { code: -32603, message: 'the model request failed', data: { elapsedMs: 2_500 } },
    });

    expect(await reply.catch((error: unknown) => error)).toMatchObject({
      name: 'ChatError',
      message: 'the model request failed',
      timing: { elapsedMs: 2_500 },
    });
  });

  it.each<[string, object]>([
    ['its answer', { result: { stopReason: 'end' } }],
    ['a failure', { error: { code: -32004, message: 'failed', data: { kind: 'overloaded' } } }],
  ])('passes nothing on that arrives right behind %s, in the same piece', async (_name, answer) => {
    const context = setup();
    const steps: unknown[] = [];
    const pieces: string[] = [];
    const reply = context.chat.send(
      'hi',
      (piece) => pieces.push(piece),
      (step) => steps.push(step),
    );
    const id = await prepare(context);
    context.fromCore({
      method: 'chat/thinking',
      params: { requestId: id, block: 0, step: 'start' },
    });
    // No turn of the event loop between the answer and what follows it.
    context.fromCoreTogether([
      { id, ...answer },
      { method: 'chat/thinking', params: { requestId: id, block: 0, step: 'text', text: 'LATE' } },
      { method: 'chat/delta', params: { requestId: id, text: 'LATE' } },
    ]);
    await reply.catch(() => undefined);

    expect(steps).toEqual([{ block: 0, step: 'start' }]);
    expect(pieces).toEqual([]);
  });

  it('does nothing when no reply is being written, and does not affect the next one', async () => {
    const context = setup();
    const { chat, sent, fromCore } = context;
    chat.cancel();
    const reply = chat.send('hi', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });

    await expect(reply).resolves.toMatchObject({ stopReason: 'end' });
    expect(sent.some((message) => 'method' in message && message.method === '$/cancel')).toBe(
      false,
    );
  });
});

describe('ChatSession.setAside and resume', () => {
  it('sets the conversation aside, so the next message begins a new one', async () => {
    const context = setup();
    const { chat, fromCore, methods } = context;
    const first = chat.send('hi', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await first;

    expect(await chat.setAside()).toEqual({ generation: 1, id: 'c1' });
    const second = chat.send('again', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await second;
    expect(methods()).toEqual([
      'model/set',
      'conversation/create',
      'chat/send',
      'conversation/create',
      'chat/send',
    ]);
  });

  it('resolves with nothing when no conversation had begun', async () => {
    const { chat, sent } = setup();

    await expect(chat.setAside()).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('stops a reply that is being written and waits until it has ended', async () => {
    const context = setup();
    const { chat, sent, fromCore } = context;
    const reply = chat.send('hi', () => undefined);
    const id = await prepare(context);
    let setAside = false;
    const aside = chat.setAside().then((value) => {
      setAside = true;
      return value;
    });
    await settle();

    expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', method: '$/cancel', params: { id } });
    expect(setAside).toBe(false);
    fromCore({ id, result: { stopReason: 'cancelled' } });
    await expect(reply).resolves.toMatchObject({ stopReason: 'cancelled' });
    await expect(aside).resolves.toEqual({ generation: 1, id: 'c1' });
  });

  it('resumes a conversation, and the next message goes to it', async () => {
    const context = setup();
    const { chat, sent, fromCore } = context;
    const first = chat.send('hi', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await first;
    const earlier = await chat.setAside();

    await chat.resume(earlier);
    const next = chat.send('back again', () => undefined);
    await settle();
    expect(sent.at(-1)).toMatchObject({
      method: 'chat/send',
      params: { conversationId: 'c1', text: 'back again' },
    });
    fromCore({ id: (sent.at(-1) as { id: number }).id, result: { stopReason: 'end' } });
    await next;
  });

  it('resumes a conversation of a core that has stopped since, and refuses the next message', async () => {
    const context = setup();
    const { chat, state, fromCore } = context;
    const first = chat.send('hi', () => undefined);
    fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await first;
    const earlier = await chat.setAside();
    state.generation = 2;

    await chat.resume(earlier);
    const next = chat.send('hi', () => undefined);
    await settle();
    fromCore({ id: (context.sent.at(-1) as { id: number }).id, result: {} });
    await expect(next).rejects.toBeInstanceOf(ConversationLostError);
    expect(context.methods().slice(-1)).toEqual(['model/set']);
  });

  it('resumes without asking the core, so a core that cannot start changes nothing yet', async () => {
    const { chat, sent } = setup({ holdCore: true });

    await chat.resume({ generation: 1, id: 'c1' });
    await chat.resume(undefined);
    expect(sent).toEqual([]);
  });
});

describe('closing a conversation', () => {
  it('lets the core go of it, unless the core started again since', async () => {
    const context = setup();
    const reply = context.chat.send('hi', () => undefined);
    context.fromCore({ id: await prepare(context), result: { stopReason: 'end' } });
    await reply;
    const conversation = { generation: 1, id: 'c1' };

    const closing = context.chat.close(conversation);
    await settle();
    const asked = context.sent.at(-1) as { id: number };
    expect(asked).toMatchObject({ method: 'chat/close', params: { conversationId: 'c1' } });
    context.fromCore({ id: asked.id, result: {} });
    await closing;

    const before = context.sent.length;
    context.state.generation = 2;
    await context.chat.close(conversation);
    expect(context.sent).toHaveLength(before);
  });
});

describe('several chats of one window', () => {
  /** Plays the core until `count` messages were sent: each new conversation gets its own id. */
  async function sendsOf(context: ReturnType<typeof setup>, count: number) {
    const answered = new Set<unknown>();
    let made = 0;
    for (let round = 0; round < 50; round += 1) {
      await settle();
      const sends = context.sent.filter(
        (message): message is { id: number; method: string; params: unknown } & Message =>
          'method' in message && message.method === 'chat/send',
      );
      if (sends.length === count) {
        return sends;
      }
      for (const message of context.sent) {
        if ('method' in message && 'id' in message && !answered.has(message.id)) {
          if (message.method === 'chat/send') {
            continue;
          }
          answered.add(message.id);
          made += message.method === 'conversation/create' ? 1 : 0;
          context.fromCore({
            id: message.id,
            result:
              message.method === 'conversation/create'
                ? { conversationId: `c${String(made)}` }
                : {},
          });
        }
      }
    }
    throw new Error('the messages were not sent');
  }

  it('write their replies at the same time, apart, with the model chosen once', async () => {
    const context = setup();
    const a = context.chat.chat();
    const b = context.chat.chat();
    const pieces = { a: [] as string[], b: [] as string[] };
    const first = a.send('one', (piece) => pieces.a.push(piece));
    const second = b.send('two', (piece) => pieces.b.push(piece));
    const [toA, toB] = await sendsOf(context, 2);
    if (toA === undefined || toB === undefined) {
      throw new Error('two messages were expected');
    }

    expect(a.sending && b.sending).toBe(true);
    expect(toA.params).toMatchObject({ conversationId: 'c1', text: 'one' });
    expect(toB.params).toMatchObject({ conversationId: 'c2', text: 'two' });
    expect(context.methods().filter((method) => method === 'model/set')).toHaveLength(1);
    context.fromCore({ method: 'chat/delta', params: { requestId: toB.id, text: 'B' } });
    context.fromCore({ method: 'chat/delta', params: { requestId: toA.id, text: 'A' } });
    context.fromCore({ id: toB.id, result: { stopReason: 'end' } });
    context.fromCore({ id: toA.id, result: { stopReason: 'end' } });

    await expect(first).resolves.toMatchObject({ stopReason: 'end' });
    await expect(second).resolves.toMatchObject({ stopReason: 'end' });
    expect(pieces).toEqual({ a: ['A'], b: ['B'] });
    expect(a.conversation).toEqual({ generation: 1, id: 'c1' });
  });

  it('are stopped one by one', async () => {
    const context = setup();
    const a = context.chat.chat();
    const firstReply = a.send('one', () => undefined);
    const [toA] = await sendsOf(context, 1);
    context.fromCore({ id: toA?.id, result: { stopReason: 'end' } });
    await firstReply;
    const b = context.chat.chat();
    const writing = b.send('two', () => undefined);
    const again = a.send('three', () => undefined);
    const sends = await sendsOf(context, 3);

    // Stopping one chat asks the core to stop its request only.
    b.cancel();
    const cancels = context.sent.filter(
      (message) => 'method' in message && message.method === '$/cancel',
    );
    expect(cancels).toEqual([expect.objectContaining({ params: { id: sends[1]?.id } })]);
    context.fromCore({ id: sends[2]?.id, result: { stopReason: 'end' } });
    await again;
    context.fromCore({ id: sends[1]?.id, result: { stopReason: 'cancelled' } });
    await writing;
  });
});

describe('ChatSession saved chats after the core started again', () => {
  // Chat ids are 32 hexadecimal digits.
  const A = 'a'.repeat(32);
  const B = 'b'.repeat(32);
  const item = (chatId: string) => ({ chatId, title: 'a chat', turns: 1, lastAt: 1 });
  const lastId = (sent: Message[]) => (sent.at(-1) as { id: number }).id;

  it('looks a chat up in the list of a new core, page by page, before opening it', async () => {
    const context = setup();
    const { chat, sent, state, fromCore, methods } = context;
    const listing = chat.listSaved();
    await settle();
    fromCore({ id: lastId(sent), result: { chats: [item(A)] } });
    await listing;

    // The same core opens a chat its list gave at once.
    const first = chat.openSaved(A);
    await settle();
    expect(methods()).toEqual(['chats/list', 'chats/open']);
    fromCore({ id: lastId(sent), error: { code: -32013, message: 'gone', data: { why: 'busy' } } });
    await expect(first).rejects.toBeInstanceOf(ChatError);

    // A core started again has listed nothing, so the chat is looked up first.
    state.generation = 2;
    const second = chat.openSaved(A);
    await settle();
    fromCore({
      id: lastId(sent),
      result: { chats: [item(B)], next: { lastAt: 1, chatId: B } },
    });
    await settle();
    expect(sent.at(-1)).toMatchObject({
      method: 'chats/list',
      params: { after: { lastAt: 1, chatId: B } },
    });
    fromCore({ id: lastId(sent), result: { chats: [item(A)] } });
    await settle();
    expect(sent.at(-1)).toMatchObject({ method: 'chats/open', params: { chatId: A } });
    fromCore({ id: lastId(sent), error: { code: -32013, message: 'gone', data: { why: 'busy' } } });
    await expect(second).rejects.toBeInstanceOf(ChatError);
  });
});

describe('ChatSession what a reply changed', () => {
  const FILE = { root: '/work', path: 'a.ts' };
  const answer = async (context: ReturnType<typeof setup>, method: string, result: unknown) => {
    await settle();
    const last = context.sent.at(-1) as { id: number; method: string; params: unknown };
    expect(last.method).toBe(method);
    context.fromCore({ id: last.id, result });
    return last.params;
  };

  it('names the turn of a reply that changed files, also of one that failed, and of no other', async () => {
    const context = setup();
    const { chat, fromCore } = context;
    const run = async (id: () => Promise<number>, ending: object) => {
      const reply = chat.send('hi', () => undefined);
      reply.catch(() => undefined);
      fromCore({ id: await id(), ...ending });
      return reply.catch((error: unknown) => error as ChatError);
    };
    const next = () => prepare(context);
    const turn = { generation: 1, conversationId: 'c1' };
    const changed = await run(next, { result: { stopReason: 'end', changes: { files: 1 } } });
    expect(changed.turn).toMatchObject(turn);
    const failed = await run(next, {
      error: { code: -32603, message: 'no', data: { changes: { files: 1 } } },
    });
    expect(failed).toBeInstanceOf(ChatError);
    expect(failed.turn).toMatchObject(turn);
    expect(failed.turn?.requestId).not.toBe(changed.turn?.requestId);
    expect((await run(next, { result: { stopReason: 'end' } })).turn).toBeUndefined();
  });

  it('asks the core about the turn, and refuses an answer that is not well formed', async () => {
    const context = setup();
    const { chat, state } = context;
    const turn = { generation: 1, conversationId: 'c1', requestId: 3 };
    const about = { conversationId: 'c1', requestId: 3 };

    const review = chat.review(turn);
    expect(await answer(context, 'chat/turnReview', { files: [], more: 0 })).toEqual(about);
    expect(await review).toEqual({ files: [], more: 0 });

    const file = chat.turnFile(turn, FILE.root, FILE.path);
    expect(await answer(context, 'chat/turnFile', { content: 'b25l' })).toEqual({
      ...about,
      ...FILE,
    });
    expect(Buffer.from(await file).toString()).toBe('one');

    const lines = chat.turnLines(turn, FILE.root, FILE.path);
    await answer(context, 'chat/turnLines', { added: 1 });
    await expect(lines).rejects.toBeInstanceOf(ChatError);

    // A core started again knows nothing of the turn, and is not asked.
    state.generation = 2;
    const count = context.sent.length;
    await expect(chat.review(turn)).rejects.toThrow('restarted');
    expect(context.sent).toHaveLength(count);
  });
});

describe('ChatSession messages sent while a reply is written', () => {
  const written = (context: ReturnType<typeof setup>, method: string) =>
    context.sent.filter(
      (message): message is Message & { id: number; params: unknown } =>
        'method' in message && message.method === method,
    );

  it('are sent once the message of the reply has left, and what becomes of them is told', async () => {
    const context = setup();
    const { fromCore } = context;
    const line = context.chat.chat();
    const told: string[] = [];
    const reply = line.send(
      'add a discount',
      () => undefined,
      ...([undefined, undefined, undefined, undefined, undefined] as const),
      (message, state) => told.push(`${String(message)} ${state}`),
    );
    const numbers = [line.add('not for students'), line.add('round it down')];
    await settle();
    fromCore({ id: 1, result: {} });
    await settle();
    expect(written(context, 'chat/add')).toEqual([]);
    fromCore({ id: 2, result: { conversationId: 'c1' } });
    await settle();
    const id = written(context, 'chat/send')[0]?.id;
    const adds = written(context, 'chat/add');
    expect(adds.map(({ params }) => params)).toEqual([
      { conversationId: 'c1', text: 'not for students' },
      { conversationId: 'c1', text: 'round it down' },
    ]);
    fromCore({ id: adds[0]?.id, result: { message: 1 } });
    // The reply has ended for the core.
    fromCore({ id: adds[1]?.id, error: { code: -32016, message: 'no reply is being written' } });
    expect(await Promise.all(numbers)).toEqual([1, undefined]);

    fromCore({ method: 'chat/added', params: { requestId: id, message: 1, state: 'read' } });
    fromCore({ method: 'chat/added', params: { requestId: id, message: 1, state: 'lost' } });
    fromCore({ method: 'chat/added', params: { requestId: 99, message: 1, state: 'next' } });
    expect(told).toEqual(['1 read']);

    const taken = line.take(1);
    await settle();
    fromCore({ id: written(context, 'chat/take')[0]?.id, result: { taken: true } });
    expect(await taken).toBe(true);
    fromCore({ id, result: { stopReason: 'end' } });
    await reply;
    // Nothing is sent into a reply that has ended.
    expect(await line.add('too late')).toBeUndefined();
    expect(written(context, 'chat/add')).toHaveLength(2);
    // One that is kept for later can still be taken back.
    const later = line.take(2);
    await settle();
    fromCore({ id: written(context, 'chat/take')[1]?.id, result: { taken: true } });
    expect(await later).toBe(true);
    expect(written(context, 'chat/take')[1]?.params).toEqual({ conversationId: 'c1', message: 2 });
  });

  it('are taken back from the core just before one that was kept for later is sent', async () => {
    const context = setup();
    const line = context.chat.chat();
    const none = [undefined, undefined, undefined, undefined, undefined, undefined] as const;
    const reply = line.send('update the README', () => undefined, ...none, 4);
    const id = await prepare(context);
    expect(context.methods().slice(-2)).toEqual(['chat/take', 'chat/send']);
    expect(written(context, 'chat/take')[0]?.params).toEqual({
      conversationId: 'c1',
      message: 4,
      starts: true,
    });
    context.fromCore({ id, result: { stopReason: 'end' } });
    await reply;
  });
});
