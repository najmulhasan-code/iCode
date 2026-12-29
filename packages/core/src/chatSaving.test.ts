import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { MIN_SQLITE, type SqliteModule } from './chatDb.js';
import { ChatSaver, type SavingStore, TAKEN_OVER } from './chatSaving.js';
import { ChatStore } from './chatStore.js';
import { Conversation } from './conversation.js';
import { type ChatMessage, textMessage } from './model.js';
import { turnEndBody, turnStartBody } from './sessionRecords.js';
import type { ToolRequest } from './tools.js';

/** Whether this runtime has the SQLite the store needs. The runtime VS Code ships has. */
const supported = await import('node:sqlite').then(
  (module) => {
    const probe = new (module as SqliteModule).DatabaseSync(':memory:');
    const found = String(probe.prepare('select sqlite_version() as v').get()?.v).split('.');
    probe.close();
    const sign = MIN_SQLITE.map((least, at) => Math.sign(Number(found[at] ?? 0) - least)).find(
      (one) => one !== 0,
    );
    return sign !== -1;
  },
  () => false,
);

describe.skipIf(!supported)('saving a conversation as it goes, on a real store', () => {
  // The worker runs the built file: the test script builds first.
  const workerFile = fileURLToPath(new URL('../dist/chatWorker.js', import.meta.url));
  const WORKSPACE = 'b'.repeat(64);
  const REQUEST = { adapter: 'anthropic', builder: 1, model: 'some-model' };
  const roots: string[] = [];
  const stores: ChatStore[] = [];
  afterAll(async () => {
    for (const store of stores) {
      await store.close();
    }
    for (const root of roots) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const open = async (root?: string): Promise<{ root: string; store: ChatStore }> => {
    const at = root ?? (await mkdtemp(join(tmpdir(), 'icode-saving-')));
    if (root === undefined) {
      roots.push(at);
    }
    const store = await ChatStore.open({ root: at, workerFile });
    stores.push(store);
    return { root: at, store };
  };
  const request: ToolRequest = {
    key: 'a',
    name: 'read_file',
    rawInput: '{"path":"a.ts"}',
    state: 'valid',
    input: { path: 'a.ts' },
  };
  const asks: ChatMessage = { role: 'assistant', parts: [{ kind: 'tool-request', request }] };
  const answers: ChatMessage = {
    role: 'user',
    parts: [{ kind: 'tool-result', result: { requestKey: 'a', content: '1: x', failed: false } }],
  };
  const done = textMessage('assistant', 'Done.');
  const read = async (store: ChatStore, chat: string | undefined) => {
    const got = await store.readChat(chat ?? '');
    if (got.outcome !== 'done') {
      throw new Error(`expected done, got ${got.outcome}`);
    }
    return got.value;
  };

  it('saves a turn with a tool round step by step, and a read gives the conversation back', async () => {
    const { store } = await open();
    const saver = new ChatSaver({ store, workspace: WORKSPACE });
    const conversation = new Conversation();
    const turn = conversation.begin('fix it');
    const memory = new Map<string, string>();

    await saver.begin({ user: 'fix it', request: REQUEST });
    await saver.step(asks, {}, memory);
    memory.set('adapter', 'remembered');
    await saver.step(
      answers,
      { tools: [{ key: 'a', name: 'read_file', state: 'succeeded' }] },
      memory,
    );
    await saver.step(done, {}, memory);
    turn.endWith([asks, answers, done], true);
    await saver.finish({ outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 3 });
    const chat = await read(store, saver.chat);

    expect(saver.state).toBe('saving');
    expect(chat.reading.messages).toEqual(conversation.messages);
    expect(chat.reading.memory).toEqual(new Map([['adapter', 'remembered']]));
    expect(chat.reading.display.map(({ kind }) => kind)).toEqual(['user', 'tool', 'reply']);
  });

  it('keeps a note to tell between turns, for the next message after reopening', async () => {
    const { store } = await open();
    const saver = new ChatSaver({ store, workspace: WORKSPACE });
    await saver.begin({ user: 'fix it', request: REQUEST });
    await saver.step(done, {}, new Map());
    await saver.finish({ outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 1 });
    await saver.between('The files hold again what they held before.');

    expect((await read(store, saver.chat)).reading.pending).toEqual([
      'The files hold again what they held before.',
    ]);
  });

  it('stops saving for good when a step is not stored, and says why with the end of the turn', async () => {
    const { store } = await open();
    const full: SavingStore = {
      createChat: store.createChat.bind(store),
      reserveTurn: store.reserveTurn.bind(store),
      takeOver: store.takeOver.bind(store),
      appendStep: () => Promise.resolve({ outcome: 'full' }),
      appendShortening: store.appendShortening.bind(store),
      finishTurn: store.finishTurn.bind(store),
      writeBetween: store.writeBetween.bind(store),
      presence: store.presence.bind(store),
    };
    const saver = new ChatSaver({ store: full, workspace: WORKSPACE });
    await saver.begin({ user: 'fix it', request: REQUEST });
    await saver.step(done, {}, new Map());
    await saver.finish({ outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 1 });
    const stopped = await read(store, saver.chat);
    await saver.begin({ user: 'again', request: REQUEST });

    expect(saver.state).toBe('stopped');
    expect(saver.stopped).toBe('full');
    expect(stopped.reading.end).toEqual({ kind: 'stopped', why: 'full' });
    expect((await read(store, saver.chat)).identity).toEqual(stopped.identity);
  });

  it('keeps what acted of a turn in which saving stopped', async () => {
    const { store } = await open();
    const refusing: SavingStore = {
      createChat: store.createChat.bind(store),
      reserveTurn: store.reserveTurn.bind(store),
      takeOver: store.takeOver.bind(store),
      appendStep: (chat, step, notes, op) =>
        (step.index as number) < 2
          ? store.appendStep(chat, step, notes, op)
          : Promise.resolve({ outcome: 'full' }),
      appendShortening: store.appendShortening.bind(store),
      finishTurn: store.finishTurn.bind(store),
      writeBetween: store.writeBetween.bind(store),
      presence: store.presence.bind(store),
    };
    const saver = new ChatSaver({ store: refusing, workspace: WORKSPACE });
    await saver.begin({ user: 'fix it', request: REQUEST });
    await saver.step(asks, {}, new Map());
    await saver.step(answers, {}, new Map());
    await saver.step(done, {}, new Map());
    await saver.finish({ outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 3 });

    expect((await read(store, saver.chat)).reading.messages).toEqual([
      textMessage('user', 'fix it'),
      asks,
      answers,
    ]);
  });

  it('writes a note that came while a turn ran once the turn has ended', async () => {
    const { store } = await open();
    const saver = new ChatSaver({ store, workspace: WORKSPACE });
    await saver.begin({ user: 'fix it', request: REQUEST });
    const note = saver.between('The files hold again what they held before.');
    await saver.step(done, {}, new Map());
    await saver.finish({ outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 1 });
    await note;
    const chat = await read(store, saver.chat);

    expect(chat.records.map(({ t }) => t)).toEqual([
      'header',
      'turn-start',
      'step',
      'turn-end',
      'pending',
    ]);
    expect(chat.reading.pending).toEqual(['The files hold again what they held before.']);
  });

  it('leaves a chat another window took over, and holds back its changes', async () => {
    const { root, store } = await open();
    let taken = 0;
    const saver = new ChatSaver({
      store,
      workspace: WORKSPACE,
      onTaken: () => {
        taken += 1;
      },
    });
    await saver.begin({ user: 'fix it', request: REQUEST });
    expect(await saver.held()).toBeUndefined();
    const { store: other } = await open(root);
    const seen = await read(other, saver.chat);
    const took = await other.takeOver(
      seen,
      turnEndBody({ turn: 0, outcome: 'interrupted', why: 'core-stopped' }),
      turnStartBody({ turn: 1, user: 'mine now', request: REQUEST }),
    );
    expect(took.outcome).toBe('done');

    expect(await saver.held()).toBe(TAKEN_OVER);
    await saver.step(done, {}, new Map());
    expect(saver.state).toBe('taken');
    expect(taken).toBe(1);
  });

  it('goes on in a chat read back, and takes over the turn another engine left open', async () => {
    const { store, root } = await open();
    const first = new ChatSaver({ store, workspace: WORKSPACE });
    await first.begin({ user: 'fix it', request: REQUEST });
    await first.step(done, {}, new Map([['a', 'x']]));
    // The first engine stops without ending its turn. Another reads the chat.
    const { store: other } = await open(root);
    const seen = await read(other, first.chat);
    const next = new ChatSaver({ store: other, workspace: WORKSPACE, from: seen });
    await next.begin({ user: 'go on', request: REQUEST });
    await next.step(done, {}, new Map([['a', 'x']]));
    await next.finish({ outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 1 });
    const after = await read(other, first.chat);

    expect(next.state).toBe('saving');
    expect(next.chat).toBe(first.chat);
    expect(after.reading.turns.map((turn) => turn.end?.outcome)).toEqual(['interrupted', 'reply']);
    // Nothing remembered was written again: the chat held it already.
    expect(after.records.filter((record) => record.t === 'note')).toHaveLength(1);
  });

  it('stops saving, and lets the turn go on, when a turn left open cannot be taken over', async () => {
    const { store, root } = await open();
    const first = new ChatSaver({ store, workspace: WORKSPACE });
    await first.begin({ user: 'fix it', request: REQUEST });
    const { store: other } = await open(root);
    const seen = await read(other, first.chat);
    let taken = 0;
    const next = new ChatSaver({
      store: { ...bound(other), takeOver: () => Promise.resolve({ outcome: 'full' }) },
      workspace: WORKSPACE,
      from: seen,
      onTaken: () => {
        taken += 1;
      },
    });
    await next.begin({ user: 'go on', request: REQUEST });

    expect(next.state).toBe('stopped');
    expect(next.stopped).toBe('full');
    expect(taken).toBe(0);
  });
});

/** The parts of a store a saver uses, each bound to it. */
function bound(store: ChatStore): SavingStore {
  return {
    createChat: store.createChat.bind(store),
    reserveTurn: store.reserveTurn.bind(store),
    takeOver: store.takeOver.bind(store),
    appendStep: store.appendStep.bind(store),
    appendShortening: store.appendShortening.bind(store),
    finishTurn: store.finishTurn.bind(store),
    writeBetween: store.writeBetween.bind(store),
    presence: store.presence.bind(store),
  };
}
