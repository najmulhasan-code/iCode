import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ChatGroup, openChatGroup } from './chatFile.js';
import {
  CHAT_LOCK,
  type ChatLock,
  ChatLocks,
  type LockSurroundings,
  type TakeOutcome,
  isProcessGone,
} from './chatLock.js';

// Real files. The calls to the disk go through here, so that a window can
// be held up between two of them while others go on.

type Disk = typeof import('node:fs/promises');
type Handle = Awaited<ReturnType<Disk['open']>>;

const hooks = vi.hoisted(() => ({
  /** Called once a call is over and before its answer is given: what it was, and its path. */
  after: undefined as ((call: string, path: string) => Promise<void>) | undefined,
  /** Whether reading a folder misses the names in it, as it can while they change. */
  missed: false,
  /** Called with each file that is opened. */
  opened: undefined as ((handle: Handle) => void) | undefined,
  /** The end of a path that cannot be removed. */
  stays: undefined as string | undefined,
}));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<Disk>();
  return {
    ...real,
    mkdir: async (path: string, how: { mode: number }) => {
      await real.mkdir(path, how);
      await hooks.after?.('folder', path);
    },
    readdir: async (path: string) => {
      const names = await real.readdir(path);
      await hooks.after?.('names', path);
      return hooks.missed ? [] : names;
    },
    readFile: async (path: string, how: { encoding: 'utf8'; flag: string }) => {
      const text = await real.readFile(path, how);
      await hooks.after?.('read', path);
      return text;
    },
    open: async (...given: Parameters<Disk['open']>) => {
      const handle = await real.open(...given);
      hooks.opened?.(handle);
      return handle;
    },
    unlink: (path: string) =>
      hooks.stays !== undefined && path.endsWith(hooks.stays)
        ? Promise.reject(Object.assign(new Error('held'), { code: 'EBUSY' }))
        : real.unlink(path),
  };
});

const CHAT = '2026-01-02-0304-abcd';
let base: string;
let group: ChatGroup;
/** The numbers of processes that are gone. */
const gone = new Set<number>();

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'icode-chat-lock-'));
  group = await openChatGroup(join(base, 'home'), ['/work/site']);
  await mkdir(join(base, 'home', 'chats', group.name));
});

const taken: ChatLock[] = [];
afterEach(async () => {
  hooks.after = undefined;
  hooks.missed = false;
  hooks.opened = undefined;
  hooks.stays = undefined;
  gone.clear();
  await Promise.all(taken.splice(0).map((lock) => lock.letGo()));
  await rm(base, { recursive: true, force: true, maxRetries: 10 });
});

/** A window: its time and its beats pass only when the test says so. */
class Window {
  time = 0;
  readonly #works = new Set<() => void>();
  readonly locks: ChatLocks;

  constructor(pid: number, machine = 'a'.repeat(16)) {
    const surroundings: LockSurroundings = {
      pid,
      machine,
      gone: (other) => gone.has(other),
      elapsed: () => this.time,
      every: (_ms, work) => {
        this.#works.add(work);
        return () => this.#works.delete(work);
      },
    };
    this.locks = new ChatLocks(surroundings);
  }

  /** Whether it has a lock whose count goes on. */
  get beats(): boolean {
    return this.#works.size > 0;
  }

  async beat(): Promise<void> {
    for (const work of this.#works) {
      work();
    }
    // The count is on the disk when a handle was written to and read again.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  async take(evenHeld = false): Promise<TakeOutcome> {
    const answer = await this.locks.take(group, CHAT, { evenHeld });
    if (answer.outcome === 'done') {
      taken.push(answer.value);
    }
    return answer;
  }

  async lock(evenHeld = false): Promise<ChatLock> {
    const answer = await this.take(evenHeld);
    if (answer.outcome !== 'done') {
      throw new Error(`answered ${answer.outcome}`);
    }
    return answer.value;
  }

  /** Looks again after some time. */
  look(after: number = CHAT_LOCK.beatMs): Promise<string> {
    this.time += after;
    return this.locks.look(group, CHAT);
  }
}

const folder = (): string => join(base, 'home', 'chats', group.name, 'locks', CHAT);
const numbers = async (): Promise<string[]> => (await readdir(folder())).sort();

describe('a chat', () => {
  it('is written in by one window until that lets go', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    expect(await other.look()).toBe('free');
    const first = await one.lock();

    expect(first.mine()).toBe(true);
    expect(await other.look()).toBe('held');
    expect(await other.take()).toEqual({ outcome: 'held' });

    await first.letGo();
    expect(first.mine()).toBe(false);
    expect(one.beats).toBe(false);
    expect(await other.look()).toBe('free');
    const second = await other.lock();
    expect(second.mine()).toBe(true);
    // The numbers go on, and only the newest stays.
    expect(await numbers()).toEqual(['2']);
  });

  it('is taken at once from a window that is gone', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    await one.lock();
    gone.add(1);

    expect(await other.look()).toBe('left');
    expect((await other.lock()).mine()).toBe(true);
  });

  it('is not taken because a number is no process here, when it was one of another computer', async () => {
    const [one, other] = [new Window(1, 'b'.repeat(16)), new Window(2)];
    await one.lock();
    gone.add(1);

    expect(await other.take()).toEqual({ outcome: 'held' });
  });

  it('is taken from a window that is there and does not move for some looks', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    const first = await one.lock();
    const looks: string[] = [];
    for (let look = 0; look < CHAT_LOCK.looks; look += 1) {
      looks.push(await other.look());
    }

    expect(looks).toEqual(['held', 'held', 'held', 'left']);
    expect((await other.lock()).mine()).toBe(true);
    expect(first.mine()).toBe(false);
  });

  it('is not taken while its window moves, however long that goes on', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    const first = await one.lock();
    for (let look = 0; look < 3 * CHAT_LOCK.looks; look += 1) {
      if (look % 2 === 0) {
        await one.beat();
      }
      expect(await other.look()).toBe('held');
    }
    expect(first.mine()).toBe(true);
  });

  it('counts looks and not time: hours of sleep are one look, and looks close together are none', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    await one.lock();

    expect(await other.look()).toBe('held');
    expect(await other.look(8 * 60 * 60 * 1000)).toBe('held');
    for (let look = 0; look < 20; look += 1) {
      expect(await other.look(10)).toBe('held');
    }
    expect(await other.look()).toBe('held');
    expect(await other.look()).toBe('left');
  });

  it('is taken from a window that moves when the person says so', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    const first = await one.lock();
    const second = await other.lock(true);

    expect(first.mine()).toBe(false);
    expect(one.beats).toBe(false);
    expect(second.mine()).toBe(true);
  });

  it('stays with the window that took it, whatever the one before still does', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    const first = await one.lock();
    const second = await other.lock(true);
    const before = await readFile(join(folder(), '2'), 'utf8');

    // It has not looked yet, so it does not know.
    await one.beat();
    await first.letGo();

    expect(await numbers()).toEqual(['2']);
    expect(await readFile(join(folder(), '2'), 'utf8')).toBe(before);
    expect(second.mine()).toBe(true);
  });

  it('has no lock when no chat can have its name', async () => {
    const { locks } = new Window(1);

    expect(await locks.take(group, '../elsewhere')).toEqual({ outcome: 'failed' });
    await expect(locks.look(group, '../elsewhere')).rejects.toThrow();
    expect(await readdir(join(base, 'home', 'chats', group.name))).toEqual([]);
  });

  it('has no lock made by only looking', async () => {
    await new Window(1).look();

    expect(await readdir(join(base, 'home', 'chats', group.name))).toEqual([]);
  });
});

describe('windows that are held up between two steps', () => {
  /** Does something once, after a call for a path that ends so. */
  const during = (call: string, end: string, work: () => Promise<void>): void => {
    hooks.after = async (made, path) => {
      if (made === call && path.endsWith(end)) {
        hooks.after = undefined;
        await work();
      }
    };
  };

  it('do not both take one lock that was left', async () => {
    const [one, two, three] = [new Window(1), new Window(2), new Window(3)];
    await one.lock();
    gone.add(1);
    let second: ChatLock | undefined;
    during('read', '/1', async () => {
      second = await two.lock();
    });

    expect(await three.take()).toEqual({ outcome: 'busy' });
    expect(second?.mine()).toBe(true);
    expect(await numbers()).toEqual(['2']);
  });

  it('take nothing from a later window, when others came and went meanwhile', async () => {
    const [one, two, three, four] = [new Window(1), new Window(2), new Window(3), new Window(4)];
    await one.lock();
    gone.add(1);
    let last: ChatLock | undefined;
    during('read', '/1', async () => {
      await (await two.lock()).letGo();
      last = await three.lock();
    });

    // Number 2 can be made again now. It comes after nothing.
    expect(await four.take()).toEqual({ outcome: 'busy' });
    expect(last?.mine()).toBe(true);
    expect(await numbers()).toEqual(['3']);
  });

  it('take nothing from another, when reading the names missed its lock', async () => {
    const [one, two] = [new Window(1), new Window(2)];
    await (await one.lock()).letGo();
    const lock = await one.lock();
    hooks.missed = true;

    expect(await two.take()).toEqual({ outcome: 'busy' });
    expect(await two.take(true)).toEqual({ outcome: 'busy' });
    hooks.missed = false;
    expect(lock.mine()).toBe(true);
    expect(await numbers()).toEqual(['2']);
  });

  it('take nothing from a later window, when they had only made the folder of the chat', async () => {
    const [one, two, three] = [new Window(1), new Window(2), new Window(3)];
    let last: ChatLock | undefined;
    during('folder', CHAT, async () => {
      for (let look = 0; look < CHAT_LOCK.looks; look += 1) {
        await two.look();
      }
      await (await two.lock()).letGo();
      last = await three.lock();
    });

    // Number 1 can be made again now. It is not the only one.
    expect(await one.take()).toEqual({ outcome: 'busy' });
    expect(last?.mine()).toBe(true);
    expect(await numbers()).toEqual(['2']);
  });

  it('are given the time to write who they are', async () => {
    const other = new Window(2);
    await mkdir(folder(), { recursive: true });
    await writeFile(join(folder(), '1'), '');

    expect(await other.take()).toEqual({ outcome: 'held' });
    for (let look = 0; look < CHAT_LOCK.looks; look += 1) {
      await other.look();
    }
    expect((await other.lock()).mine()).toBe(true);
  });

  it('take the chat when its window let go in between', async () => {
    const [one, other] = [new Window(1), new Window(2)];
    const first = await one.lock();
    during('read', '/1', () => first.letGo());

    expect((await other.lock(true)).mine()).toBe(true);
  });
});

describe('what a window left behind', () => {
  it('is removed by the next, and only the highest number counts', async () => {
    const [one, two, three] = [new Window(1), new Window(2), new Window(3)];
    hooks.stays = '/1';
    await one.lock();
    gone.add(1);
    await two.lock();
    expect(await numbers()).toEqual(['1', '2']);
    hooks.stays = undefined;

    expect(await three.take()).toEqual({ outcome: 'held' });
    gone.add(2);
    await three.lock();
    expect(await numbers()).toEqual(['3']);
  });

  it('stays while a lower number cannot be removed', async () => {
    const windows = [1, 2, 3].map((pid) => new Window(pid));
    hooks.stays = '/1';
    for (const window of windows) {
      await (await window.lock()).letGo();
    }

    expect(await numbers()).toEqual(['1', '2', '3']);
  });

  it('is passed after some looks when it is only the folder of the chat', async () => {
    const other = new Window(2);
    await mkdir(folder(), { recursive: true });

    expect(await other.take(true)).toEqual({ outcome: 'busy' });
    for (let look = 0; look < CHAT_LOCK.looks; look += 1) {
      await other.look();
    }
    expect((await other.lock()).mine()).toBe(true);
  });

  it('is nothing when its lock could not be written', async () => {
    hooks.opened = (handle) => {
      handle.write = () => Promise.reject(Object.assign(new Error('no'), { code: 'ENOSPC' }));
    };

    expect(await new Window(1).take()).toEqual({ outcome: 'failed' });
    hooks.opened = undefined;
    expect((await new Window(2).lock()).mine()).toBe(true);
  });

  it('is not made where the folder of the locks is a link', async () => {
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, join(base, 'home', 'chats', group.name, 'locks'), 'junction');

    expect(await new Window(1).take()).toEqual({ outcome: 'failed' });
    expect(await readdir(elsewhere)).toEqual([]);
  });
});

describe('a process', () => {
  it('is gone when it ended, and is there when it runs or may not be asked about', async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const pid = child.pid ?? 0;
    await once(child, 'exit');

    expect(isProcessGone(pid)).toBe(true);
    expect(isProcessGone(process.pid)).toBe(false);
    const asked = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no'), { code: 'EPERM' });
    });
    expect(isProcessGone(pid)).toBe(false);
    asked.mockRestore();
  });
});
