import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFile, type ChatGroup, openChatGroup } from './chatFile.js';
import { deleteChat } from './chatFolder.js';
import { readImage } from './chatImages.js';
import { ChatLocks } from './chatLock.js';
import { ChatSaver, type ChatSaverOptions, TAKEN_OVER } from './chatSaving.js';
import { Conversation } from '../context/conversation.js';
import { type ChatMessage, textMessage } from '../providers/model.js';
import { picture, pictureRef } from '../testing/pictures.js';
import type { ToolRequest } from '../tools/tools.js';

// Real files in a folder of the test. `full` is how many more bytes the disk
// takes: a write beyond it arrives in part, as on a full disk.

type Disk = typeof import('node:fs/promises');
type Handle = Awaited<ReturnType<Disk['open']>>;

const disk = vi.hoisted(() => ({ left: Infinity }));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<Disk>();
  return {
    ...real,
    open: async (...given: Parameters<Disk['open']>) => {
      const handle = await real.open(...given);
      const write = handle.write.bind(handle) as (
        bytes: Uint8Array,
        from: number,
        length: number,
        at: null,
      ) => ReturnType<Handle['write']>;
      Object.assign(handle, {
        write: async (bytes: Uint8Array, from: number, length: number, at: null) => {
          const fits = Math.min(length, disk.left);
          disk.left -= fits;
          if (fits === 0) {
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return write(bytes, from, fits, at);
        },
      });
      return handle;
    },
  };
});

const REQUEST = { adapter: 'anthropic', builder: 1, model: 'some-model' };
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
const ENDED = { outcome: 'reply', stopReason: 'end', text: 'Done.', kept: 1 } as const;
const NOTE = 'The files hold again what they held before.';

let root: string;
let group: ChatGroup;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'icode-saving-'));
  group = await openChatGroup(root, ['/work/site']);
});

afterEach(async () => {
  disk.left = Infinity;
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** What a window saves with. Each has locks of its own. */
const aWindow = (more: Partial<ChatSaverOptions> = {}): ChatSaver =>
  new ChatSaver({ group, locks: new ChatLocks(), ...more });

const read = async (name: string | undefined): Promise<ChatFile> => {
  const got = await ChatFile.open(group, name ?? '');
  if (got.outcome !== 'done') {
    throw new Error(`expected done, got ${got.outcome}`);
  }
  return got.value;
};
const kinds = (chat: ChatFile): string => chat.records.map(({ t }) => t).join(' ');
const use = (saver: ChatSaver) => new ChatLocks().look(group, saver.chat ?? '');

/** A chat with one whole turn. */
const oneTurn = async (saver: ChatSaver): Promise<void> => {
  await saver.begin({ user: 'fix it', request: REQUEST });
  await saver.step(done, {}, new Map());
  await saver.finish(ENDED);
};

describe('saving a conversation as it goes', () => {
  it('saves a turn with a tool round step by step, and a read gives the conversation back', async () => {
    const saver = aWindow();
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
    await saver.finish({ ...ENDED, kept: 3 });
    const chat = await read(saver.chat);

    expect(saver.state).toBe('saving');
    expect(chat.reading.messages).toEqual(conversation.messages);
    expect(chat.reading.memory).toEqual(new Map([['adapter', 'remembered']]));
    expect(chat.reading.display.map(({ kind }) => kind)).toEqual(['user', 'tool', 'reply']);
  });

  it('holds the chat while a turn runs, and lets go of it when that has ended', async () => {
    const saver = aWindow();
    await saver.begin({ user: 'fix it', request: REQUEST });
    expect(await use(saver)).toBe('held');
    await saver.finish({ ...ENDED, kept: 0 });
    expect(await use(saver)).toBe('free');

    await saver.begin({ user: 'go on', request: REQUEST });
    expect(await use(saver)).toBe('held');
    await saver.finish({ ...ENDED, kept: 0 });
    expect(await use(saver)).toBe('free');
  });

  it('keeps a note to tell between turns, for the next message after reopening', async () => {
    const saver = aWindow();
    await oneTurn(saver);
    await saver.between(NOTE);

    expect((await read(saver.chat)).reading.pending).toEqual([NOTE]);
    expect(await use(saver)).toBe('free');
  });

  it('writes a note that came while a turn ran once the turn has ended', async () => {
    const saver = aWindow();
    await saver.begin({ user: 'fix it', request: REQUEST });
    const note = saver.between(NOTE);
    await saver.step(done, {}, new Map());
    await saver.finish(ENDED);
    await note;

    expect(kinds(await read(saver.chat))).toBe('header turn-start step turn-end pending');
  });

  it('goes on in a chat read back, and ends the turn a window left open', async () => {
    const first = aWindow();
    await first.begin({ user: 'fix it', request: REQUEST });
    await first.step(done, {}, new Map([['a', 'x']]));
    // The first window stops without a word. The person knows, and goes on in another.
    const next = aWindow({ from: await read(first.chat), toldHeld: true });
    await next.begin({ user: 'go on', request: REQUEST });
    await next.step(done, {}, new Map([['a', 'x']]));
    await next.finish(ENDED);
    const after = await read(first.chat);

    expect(next.state).toBe('saving');
    expect(next.chat).toBe(first.chat);
    expect(after.reading.turns.map((turn) => turn.end?.outcome)).toEqual(['interrupted', 'reply']);
    // Nothing remembered was written again: the chat held it already.
    expect(after.records.filter((record) => record.t === 'note')).toHaveLength(1);
  });

  it('adds nothing to a chat that is damaged before its end, and says why', async () => {
    const first = aWindow();
    await oneTurn(first);
    const { reading, name } = await read(first.chat);
    const damaged = { reading, name, damage: 'a line is missing' } as unknown as ChatFile;
    const saver = aWindow({ from: damaged });
    await saver.begin({ user: 'go on', request: REQUEST });

    expect(saver.state).toBe('stopped');
    expect(saver.stopped).toBe('damaged');
    expect(kinds(await read(first.chat))).toBe('header turn-start step turn-end');
  });
});

describe('a full disk', () => {
  it('stops saving for good, and a later end of the turn says why', async () => {
    const saver = aWindow();
    await saver.begin({ user: 'fix it', request: REQUEST });
    disk.left = 10;
    await saver.step(done, {}, new Map());
    disk.left = Infinity;
    await saver.finish(ENDED);
    const stopped = await readFile(join(root, 'chats', group.name, `${saver.chat ?? ''}.jsonl`));
    await saver.begin({ user: 'again', request: REQUEST });
    const chat = await read(saver.chat);

    expect(saver.state).toBe('stopped');
    expect(saver.stopped).toBe('full');
    expect(chat.reading.end).toEqual({ kind: 'stopped', why: 'full' });
    expect(chat.reading.display.at(-1)).toMatchObject({ notice: 'not-saved', why: 'full' });
    expect(chat.damage).toBeUndefined();
    // Nothing was written after that.
    expect(await readFile(join(root, 'chats', group.name, `${chat.name}.jsonl`))).toEqual(stopped);
    expect(await use(saver)).toBe('free');
  });

  it('keeps what acted of a turn in which saving stopped', async () => {
    const saver = aWindow();
    await saver.begin({ user: 'fix it', request: REQUEST });
    await saver.step(asks, {}, new Map());
    await saver.step(answers, {}, new Map());
    disk.left = 0;
    await saver.step(done, {}, new Map());
    disk.left = Infinity;
    await saver.finish({ ...ENDED, kept: 3 });

    expect((await read(saver.chat)).reading.messages).toEqual([
      textMessage('user', 'fix it'),
      asks,
      answers,
    ]);
  });

  it('does not save a message whose image does not arrive, and says why', async () => {
    const image = pictureRef('one');
    const imageData = () => picture('one').toString('base64');
    const saver = aWindow({ imageData });
    await oneTurn(saver);
    disk.left = 10;
    await saver.begin({ user: 'look', images: [image], request: REQUEST });
    const chat = await read(saver.chat);

    expect(saver.stopped).toBe('full');
    expect(chat.reading.display.filter(({ kind }) => kind === 'user')).toHaveLength(1);
    expect(await readImage(group, chat.name, image.id)).toBeUndefined();

    // A chat that would begin with it is not made, and leaves nothing.
    const other = aWindow({ imageData });
    const files = await readdir(join(root, 'chats', group.name));
    disk.left = 10;
    await other.begin({ user: 'look', images: [image], request: REQUEST });
    expect(other.stopped).toBe('full');
    expect(other.chat).toBeUndefined();
    expect(await readdir(join(root, 'chats', group.name))).toEqual(files);
  });

  it('leaves the chat as it was when nothing more of it arrives, and the turn goes on', async () => {
    const saver = aWindow();
    await oneTurn(saver);
    disk.left = 0;
    await saver.begin({ user: 'go on', request: REQUEST });

    expect(saver.state).toBe('stopped');
    expect(saver.stopped).toBe('full');
    expect(kinds(await read(saver.chat))).toBe('header turn-start step turn-end');
  });

  it('ends the turn a window left open as broken off, also when its own did not arrive', async () => {
    const first = aWindow();
    await first.begin({ user: 'fix it', request: REQUEST });
    const next = aWindow({ from: await read(first.chat), toldHeld: true });
    // Enough for the end of that turn, and not for the start of the next.
    disk.left = 200;
    await next.begin({ user: 'go on', request: REQUEST });
    const chat = await read(first.chat);

    expect(next.stopped).toBe('full');
    expect(kinds(chat)).toBe('header turn-start turn-end');
    expect(chat.reading.display.at(-1)).toMatchObject({ notice: 'interrupted' });
  });
});

describe('a chat in two windows', () => {
  it('is left to the window that answers in it, and nothing is written', async () => {
    const first = aWindow();
    await oneTurn(first);
    const from = await read(first.chat);
    await first.begin({ user: 'more', request: REQUEST });
    const before = (await read(first.chat)).bytes;
    let taken = 0;
    const other = aWindow({ from, onTaken: () => (taken += 1) });
    await other.begin({ user: 'mine', request: REQUEST });

    expect(other.state).toBe('taken');
    expect(taken).toBe(1);
    expect((await read(first.chat)).bytes).toBe(before);
    expect(await first.held()).toBeUndefined();
  });

  it('is not gone on with from what was read before another window went on', async () => {
    const first = aWindow();
    await oneTurn(first);
    const other = aWindow({ from: await read(first.chat) });
    await first.begin({ user: 'more', request: REQUEST });
    await first.finish({ ...ENDED, kept: 0 });
    await other.begin({ user: 'mine', request: REQUEST });

    expect(other.state).toBe('taken');
    expect((await read(first.chat)).reading.turns.map(({ start }) => start.user)).toEqual([
      'fix it',
      'more',
    ]);
    // The other window holds it no longer, so this one can go on.
    expect(await use(first)).toBe('free');
  });

  it('leaves no image behind when it was deleted in the other', async () => {
    const saver = aWindow({ imageData: () => picture('one').toString('base64') });
    await oneTurn(saver);
    await deleteChat(group, new ChatLocks(), saver.chat ?? '');
    await saver.begin({ user: 'look', images: [pictureRef('one')], request: REQUEST });

    expect(saver.state).toBe('taken');
    expect(await readdir(join(root, 'chats', group.name))).toEqual([]);
  });

  it('is gone on with by one of two that begin at the same moment, and only that one says so', async () => {
    const first = aWindow();
    await oneTurn(first);
    const windows = await Promise.all(
      ['one', 'other'].map(async (user) => ({
        user,
        saver: aWindow({ from: await read(first.chat) }),
      })),
    );
    await Promise.all(windows.map(({ user, saver }) => saver.begin({ user, request: REQUEST })));
    const chat = await read(first.chat);

    const went = windows.filter(({ saver }) => saver.state === 'saving').map(({ user }) => user);
    expect(chat.reading.turns.slice(1).map(({ start }) => start.user)).toEqual(went);
    expect(went.length).toBeLessThanOrEqual(1);
    expect([chat.damage, chat.tail]).toEqual([undefined, undefined]);
  });

  it('is taken when the person was told and goes on, and the first window then changes nothing more', async () => {
    let taken = 0;
    const first = aWindow({ onTaken: () => (taken += 1) });
    await first.begin({ user: 'fix it', request: REQUEST });
    expect(await first.held()).toBeUndefined();
    const other = aWindow({ from: await read(first.chat), toldHeld: true });
    await other.begin({ user: 'mine now', request: REQUEST });
    expect(other.state).toBe('saving');

    expect(await first.held()).toBe(TAKEN_OVER);
    await first.step(done, {}, new Map());
    await first.finish(ENDED);
    expect(first.state).toBe('taken');
    expect(taken).toBe(1);
    expect(kinds(await read(other.chat))).toBe('header turn-start turn-end turn-start');
  });

  it('keeps a note for later while the other answers in it', async () => {
    const first = aWindow();
    await oneTurn(first);
    const other = new ChatLocks();
    const held = await other.take(group, first.chat ?? '');
    await first.between(NOTE);
    expect((await read(first.chat)).reading.pending).toEqual([]);
    if (held.outcome === 'done') {
      held.value.letGo();
    }
    await first.begin({ user: 'go on', request: REQUEST, notes: [NOTE], pending: 1 });

    expect(first.state).toBe('saving');
    expect(kinds(await read(first.chat))).toMatch(/turn-end pending turn-start$/);
  });

  it('is gone for the one when the other deleted it', async () => {
    const first = aWindow();
    await oneTurn(first);
    expect(await deleteChat(group, new ChatLocks(), first.chat ?? '')).toBe('done');
    await first.begin({ user: 'go on', request: REQUEST });

    expect(first.state).toBe('taken');
    expect(await ChatFile.open(group, first.chat ?? '')).toEqual({ outcome: 'missing' });
    expect(await use(first)).toBe('free');
  });
});
