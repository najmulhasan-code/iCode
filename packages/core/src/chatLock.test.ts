import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ChatGroup, openChatGroup } from './chatFile.js';
import { CHAT_LOCK, type ChatLock, ChatLocks } from './chatLock.js';

// Real files, and a time that passes only when the test says so. Each of
// `ChatLocks` is a window; all of them are in this one process.

const hooks = vi.hoisted(() => ({
  /** The code of the error every write of a lock ends with, once its file was made. */
  fails: undefined as string | undefined,
  /** What cannot be done with a lock, as while another program holds it. */
  shut: undefined as 'read' | 'remove' | undefined,
}));
const shut = (): Error => Object.assign(new Error('held'), { code: 'EBUSY' });

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    readFileSync: (path: string, how: 'utf8') => {
      if (hooks.shut === 'read' && path.endsWith('.lock')) {
        throw shut();
      }
      return real.readFileSync(path, how);
    },
    rmSync: (path: string, how: { force: boolean }) => {
      if (hooks.shut === 'remove') {
        throw shut();
      }
      hooks.shut = undefined;
      real.rmSync(path, how);
    },
    writeFileSync: (path: string, text: string, how: { flag: string }) => {
      real.writeFileSync(path, hooks.fails === undefined ? text : '', how);
      if (hooks.fails !== undefined) {
        throw Object.assign(new Error('no'), { code: hooks.fails });
      }
    },
  };
});

const CHAT = '2026-01-02-0304-abcd';
let base: string;
let group: ChatGroup;
const taken: ChatLock[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  base = await mkdtemp(join(tmpdir(), 'icode-chat-lock-'));
  group = await openChatGroup(join(base, 'home'), ['/work/site']);
  await mkdir(folder());
});

afterEach(async () => {
  for (const lock of taken.splice(0)) {
    lock.letGo();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(base, { recursive: true, force: true });
});

const folder = (): string => join(base, 'home', 'chats', group.name);
const file = (): string => join(folder(), `${CHAT}.lock`);

async function take(window: ChatLocks, evenHeld = false): Promise<ChatLock> {
  const answer = await window.take(group, CHAT, { evenHeld });
  if (answer.outcome !== 'done') {
    throw new Error(`answered ${answer.outcome}`);
  }
  taken.push(answer.value);
  return answer.value;
}

/** What a window finds in some looks, each a while after the one before. */
async function looks(window: ChatLocks, times: number, apart: number): Promise<string[]> {
  const found: string[] = [];
  for (let look = 0; look < times; look += 1) {
    vi.advanceTimersByTime(apart);
    found.push(await window.look(group, CHAT));
  }
  return found;
}

/** Writes the lock anew as a window with another process number, or of another place, would. */
async function writtenBy(pid: number, place?: string): Promise<void> {
  const [code = '', count = '', , ...here] = (await readFile(file(), 'utf8')).split(' ');
  await writeFile(file(), [code, count, String(pid), place ?? here.join(' ')].join(' '));
}

/** The number of a process that is gone. */
async function goneProcess(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'close');
  return child.pid ?? 0;
}

describe('a chat', () => {
  it('is written in by one window until that lets go, and no file stays', async () => {
    const [one, other] = [new ChatLocks(), new ChatLocks()];
    expect(await other.look(group, CHAT)).toBe('free');
    const lock = await take(one);

    expect(lock.mine()).toBe(true);
    expect(await other.look(group, CHAT)).toBe('held');
    expect(await other.take(group, CHAT)).toEqual({ outcome: 'held' });

    lock.letGo();
    expect(lock.mine()).toBe(false);
    expect(await readdir(folder())).toEqual([]);
    expect((await take(other)).mine()).toBe(true);
  });

  it('is given to one of two windows that find it free at once', async () => {
    const answers = await Promise.all([1, 2].map(() => new ChatLocks().take(group, CHAT)));

    expect(answers.map(({ outcome }) => outcome).sort()).toEqual(['done', 'held']);
  });

  it('is left at once by a window whose process is gone', async () => {
    await take(new ChatLocks());
    await writtenBy(await goneProcess());

    expect(await new ChatLocks().look(group, CHAT)).toBe('left');
    expect((await take(new ChatLocks())).mine()).toBe(true);
  });

  it('is not left because a number is no process here, when it is one of another place', async () => {
    await take(new ChatLocks());
    await writtenBy(await goneProcess(), 'elsewhere \n');

    expect(await new ChatLocks().look(group, CHAT)).toBe('held');
  });

  it('is not left by a process that may not be asked about', async () => {
    await take(new ChatLocks());
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no'), { code: 'EPERM' });
    });

    expect(await new ChatLocks().look(group, CHAT)).toBe('held');
  });

  it('is left by a window that does not count up for some looks', async () => {
    await writeFile(file(), 'a window that hangs');

    expect(await looks(new ChatLocks(), CHAT_LOCK.looks, CHAT_LOCK.beatMs)).toEqual([
      'held',
      'held',
      'held',
      'left',
    ]);
  });

  it('is not left while its window counts up, however long that goes on', async () => {
    await take(new ChatLocks());

    expect(new Set(await looks(new ChatLocks(), 20, CHAT_LOCK.beatMs))).toEqual(new Set(['held']));
  });

  it('is not left after hours of sleep, and not after looks that are close together', async () => {
    await writeFile(file(), 'a window that slept');
    const window = new ChatLocks();
    await window.look(group, CHAT);

    expect(await looks(window, 1, 8 * 3_600_000)).toEqual(['held']);
    expect(await looks(window, 20, 100)).toEqual(Array<string>(20).fill('held'));
  });

  it('is taken from a window that writes in it when the person says so, and that one stops', async () => {
    const before = await take(new ChatLocks());
    const lock = await take(new ChatLocks(), true);

    expect([before.mine(), lock.mine()]).toEqual([false, true]);
    // The window before changes nothing of it any more.
    vi.advanceTimersByTime(CHAT_LOCK.beatMs);
    before.letGo();
    expect(lock.mine()).toBe(true);
  });

  it('is held when its lock may not be read, and is taken when the person says so', async () => {
    await take(new ChatLocks());
    const window = new ChatLocks();
    hooks.shut = 'read';
    // It is not known whether that window counts up: no number of looks says that it is gone.
    expect(new Set(await looks(window, 10, CHAT_LOCK.beatMs))).toEqual(new Set(['held']));
    expect(await window.take(group, CHAT)).toEqual({ outcome: 'held' });

    expect((await take(window, true)).mine()).toBe(true);
  });

  it('is free for the window that let it go, when the file could not be removed', async () => {
    const window = new ChatLocks();
    const lock = await take(window);
    hooks.shut = 'remove';
    lock.letGo();
    hooks.shut = undefined;

    expect(await readdir(folder())).toHaveLength(1);
    expect((await take(window)).mine()).toBe(true);
  });

  it.each(['ENOSPC', 'EPERM'])(
    'is not taken, and stays free, when writing fails: %s',
    async (code) => {
      hooks.fails = code;
      expect(await new ChatLocks().take(group, CHAT)).toEqual({ outcome: 'failed' });
      hooks.fails = undefined;

      expect(await new ChatLocks().look(group, CHAT)).toBe('free');
    },
  );

  it('is not taken where a folder is in the place of its lock', async () => {
    await mkdir(file());

    expect(await new ChatLocks().take(group, CHAT, { evenHeld: true })).toEqual({
      outcome: 'failed',
    });
  });

  it('is not taken by a name that no chat can have', async () => {
    const window = new ChatLocks();

    expect(await window.take(group, '../elsewhere')).toEqual({ outcome: 'failed' });
    await expect(window.look(group, '../elsewhere')).rejects.toThrow();
  });

  it('is not taken where its folder is a link', async () => {
    const aside = join(base, 'aside');
    await rename(folder(), aside);
    await symlink(aside, folder(), 'junction');

    expect(await new ChatLocks().take(group, CHAT)).toEqual({ outcome: 'failed' });
    expect(await readdir(aside)).toEqual([]);
  });
});
