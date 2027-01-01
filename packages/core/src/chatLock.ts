import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readFileSync, readlinkSync } from 'node:fs';
import { type FileHandle, mkdir, open, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import {
  type ChatGroup,
  type ChatWriter,
  folderOf,
  isChatName,
  isFolder,
  makeFolder,
} from './chatFile.js';
import { inside } from './storage.js';

// One window at a time writes to a chat. Which one is said by a file with a
// number, in a folder of the chat's own: the highest number counts, and what
// is in it says whose it is, or that the chat is free.
//
// A chat is taken in one way, whether it is free, was left by a window that
// is gone, or the person said so: make the file with the next number, which
// only one can, and then look whether the number before is still there. A
// number goes away only once the one after it is there, so whoever still
// finds it was the first ever to make the next. Whoever was held up in
// between finds it gone, and undoes what it made.
//
// That needs numbers that never start again. So letting go does not remove
// the file: it writes into it that the chat is free. What a window writes
// into its own file goes through the handle it made it with, never through
// the name, so it reaches no other file whatever became of the name.
//
// Number 1 has none before it. It is made by the window that made the folder
// of the chat, which only one can, too. A window that finds the folder and no
// number in it has read the names while others changed them, and tries again.
// Only when the folder stays empty was its window lost before number 1.
//
// Clocks are not compared, and the time of a file is not looked at. The
// window that holds a chat counts up a number in its file, and another one
// looks whether that number moves. A computer that slept or whose clock was
// set takes no chat from anyone.

/** The folder of the locks, inside the folder of a group. */
export const LOCKS_FOLDER = 'locks';

export const CHAT_LOCK = {
  /** How often the window that holds a chat counts up. */
  beatMs: 10_000,
  /** A look counts when this much passed since the last that did. A little less than between two beats. */
  lookMs: 9_000,
  /** After so many looks that found nothing moved, the window that holds the chat is taken for gone. */
  looks: 4,
} as const;

/** What the locks need of the computer. Replaced in tests. */
export interface LockSurroundings {
  readonly pid: number;
  /** Names this computer and where its process numbers count. */
  readonly machine: string;
  /** Whether a process of this computer is certain to be gone. With doubt it is not. */
  gone(pid: number): boolean;
  /** Milliseconds since some moment, for this process alone. */
  elapsed(): number;
  /** Does some work again and again. Gives what ends that. */
  every(ms: number, work: () => void): () => void;
}

/** What a chat is for a window that wants to write in it. */
export type ChatUse =
  /** No window writes in it. */
  | 'free'
  /** A window writes in it, or did a moment ago. */
  | 'held'
  /** The window that wrote in it is gone, or has not moved for some looks. */
  | 'left';

export type TakeOutcome =
  | { readonly outcome: 'done'; readonly value: ChatLock }
  /** Another window writes in it: the person is to be asked. */
  | { readonly outcome: 'held' }
  /** Another window was faster, or is at it now: to be tried again. */
  | { readonly outcome: 'busy' }
  /** The disk failed. Nothing was taken. */
  | { readonly outcome: 'failed' };

/** The newest lock of a chat as it was read. Number 0, without a text, when there is none in its folder. */
interface Seen {
  readonly number: number;
  readonly text: string;
}

/** What is written into a lock, always of one length, so that it is counted up in place. */
const HELD = /^held \d{10} ([0-9a-f]{32}) (\d+) ([0-9a-f]{16})\n/;
const COUNT_AT = 'held '.length;
const FREE = 'free';

const codeIn = (text: string): string | undefined => HELD.exec(text)?.[1];

const NO_LINK = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
const TO_READ = constants.O_RDONLY | NO_LINK;
const TO_MAKE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_LINK;

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Whether a failure to look at a file means that it is not there. Windows
 * can keep a removed name for as long as a handle is open, and refuses it.
 */
function isGone(error: unknown): boolean {
  const code = codeOf(error);
  return code === 'ENOENT' || (process.platform === 'win32' && code === 'EPERM');
}

/** What a lock file holds, or nothing when it is not there. */
async function textOf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, { encoding: 'utf8', flag: TO_READ });
  } catch (error) {
    if (isGone(error)) {
      return undefined;
    }
    throw error;
  }
}

/** What a lock file holds, read while nothing else of this window goes on. */
function textNow(path: string): string {
  const file = openSync(path, TO_READ);
  try {
    return readFileSync(file, 'utf8');
  } finally {
    closeSync(file);
  }
}

/** The numbers of the locks of a chat, the lowest first. */
async function numbersIn(folder: string): Promise<number[]> {
  return (await readdir(folder))
    .filter((name) => /^[1-9]\d{0,14}$/.test(name))
    .map(Number)
    .sort((one, other) => one - other);
}

/** The folder of all locks beside a chat. */
const locksOf = (group: ChatGroup): string => inside(folderOf(group), LOCKS_FOLDER);

/**
 * The folder of the locks of one chat.
 *
 * @throws Error when no chat can have the name, so that it leads nowhere else.
 */
function locksOfChat(group: ChatGroup, name: string): string {
  if (!isChatName(name)) {
    throw new Error('not the name of a chat');
  }
  return inside(locksOf(group), name);
}

const lockIn = (folder: string, number: number): string => inside(folder, String(number));

/** Makes a folder. Says whether it was this call that made it. */
async function makeNew(path: string): Promise<boolean> {
  try {
    await mkdir(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

/** The newest lock of a chat, or nothing when others are passing it at this moment. */
async function newestIn(folder: string): Promise<Seen | undefined> {
  const number = (await numbersIn(folder)).at(-1);
  if (number === undefined) {
    return { number: 0, text: '' };
  }
  const text = await textOf(lockIn(folder, number));
  return text === undefined ? undefined : { number, text };
}

/** A part of what names this computer that the system keeps in a file or a link, where it has one. */
function told(read: () => string): string {
  try {
    return read();
  } catch {
    return '';
  }
}

/**
 * Names this computer and the space its process numbers belong to: in a
 * container the same number is another process, and after a restart too.
 */
function machineName(): string {
  const parts = [
    process.platform,
    hostname(),
    told(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')),
    told(() => readlinkSync('/proc/self/ns/pid')),
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/** Whether no process has a number. One that may not be asked about is there. */
export function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return codeOf(error) === 'ESRCH';
  }
}

const here = (): LockSurroundings => ({
  pid: process.pid,
  machine: machineName(),
  gone: isProcessGone,
  elapsed: () => performance.now(),
  every: (ms, work) => {
    const timer = setInterval(work, ms);
    // A window that ends does not wait for it.
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  },
});

/** A chat that this window writes in, until it lets go or another window takes it. */
export class ChatLock implements ChatWriter {
  readonly #folder: string;
  readonly #number: number;
  readonly #code: string;
  readonly #handle: FileHandle;
  readonly #stop: () => void;
  #over = false;
  #count = 0;
  #beating = false;

  /** Made by `ChatLocks`, once the lock is certain. */
  constructor(
    folder: string,
    number: number,
    code: string,
    handle: FileHandle,
    every: LockSurroundings['every'],
  ) {
    this.#folder = folder;
    this.#number = number;
    this.#code = code;
    this.#handle = handle;
    this.#stop = every(CHAT_LOCK.beatMs, () => void this.#beat());
  }

  /**
   * Whether this window may still write. Asked directly before each write
   * and after it, and answered at once: nothing else of this window comes
   * between the answer and what is done with it.
   *
   * @throws Error when the disk does not tell. Nothing may be written then.
   */
  mine(): boolean {
    if (this.#over) {
      return false;
    }
    // In this order: the lock of this window goes away only once the next is
    // there. When the next is not there now and this one still is, there was none.
    if (lstatSync(lockIn(this.#folder, this.#number + 1), { throwIfNoEntry: false })) {
      this.#end();
      return false;
    }
    let text: string;
    try {
      text = textNow(lockIn(this.#folder, this.#number));
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') {
        throw error;
      }
      text = '';
    }
    if (codeIn(text) !== this.#code) {
      this.#end();
      return false;
    }
    return true;
  }

  /** Lets go of the chat. When it is not this window's any more, nothing of another is changed. */
  async letGo(): Promise<void> {
    if (this.#over) {
      return;
    }
    this.#over = true;
    this.#stop();
    try {
      await this.#handle.write(FREE, 0);
    } catch {
      // It then counts as left once this window is gone, or after some looks.
    }
    await this.#handle.close().catch(() => undefined);
  }

  async #beat(): Promise<void> {
    if (this.#over || this.#beating) {
      return;
    }
    this.#beating = true;
    this.#count += 1;
    try {
      await this.#handle.write(String(this.#count).padStart(10, '0'), COUNT_AT);
    } catch {
      // Another window sees a count that stands still, and may take the chat after some looks.
    } finally {
      this.#beating = false;
    }
  }

  /** The chat is another window's. */
  #end(): void {
    this.#over = true;
    this.#stop();
    void this.#handle.close().catch(() => undefined);
  }
}

/** The locks of chats as one window sees them. It remembers what it saw, so there is one of it. */
export class ChatLocks {
  readonly #here: LockSurroundings;
  /** What was seen of chats that are held, and in how many looks it stood still. */
  readonly #watched = new Map<string, { seen: Seen; looks: number; at: number }>();

  constructor(surroundings: LockSurroundings = here()) {
    this.#here = surroundings;
  }

  /**
   * What a chat is now. It changes nothing on the disk. To find out that a
   * window hangs, it is asked again every ten seconds or so.
   *
   * @throws Error when the disk does not tell.
   */
  async look(group: ChatGroup, name: string): Promise<ChatUse> {
    const folder = locksOfChat(group, name);
    try {
      const seen = await newestIn(folder);
      return seen === undefined ? 'held' : this.#judge(folder, seen);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') {
        return 'free';
      }
      throw error;
    }
  }

  /**
   * Takes a chat to write in it. What was read of the chat before may be old
   * when this is done.
   *
   * @param evenHeld Also from a window that writes in it: only when the
   *   person said so.
   */
  async take(
    group: ChatGroup,
    name: string,
    { evenHeld = false }: { readonly evenHeld?: boolean } = {},
  ): Promise<TakeOutcome> {
    try {
      const folder = locksOfChat(group, name);
      if (!(await makeFolder(locksOf(group), folderOf(group)))) {
        return { outcome: 'failed' };
      }
      const first = await makeNew(folder);
      if (!first && !(await isFolder(folder))) {
        return { outcome: 'failed' };
      }
      const seen = first ? { number: 0, text: '' } : await newestIn(folder);
      if (seen === undefined) {
        return { outcome: 'busy' };
      }
      if (!first && this.#judge(folder, seen) === 'held') {
        if (seen.number === 0) {
          return { outcome: 'busy' };
        }
        if (!evenHeld) {
          return { outcome: 'held' };
        }
      }
      const lock = await this.#follow(folder, seen);
      return lock === undefined ? { outcome: 'busy' } : { outcome: 'done', value: lock };
    } catch {
      return { outcome: 'failed' };
    }
  }

  #judge(folder: string, seen: Seen): ChatUse {
    if (seen.text.startsWith(FREE)) {
      this.#watched.delete(folder);
      return 'free';
    }
    const [, , pid, machine] = HELD.exec(seen.text) ?? [];
    if (machine === this.#here.machine && this.#here.gone(Number(pid))) {
      return 'left';
    }
    const now = this.#here.elapsed();
    const before = this.#watched.get(folder);
    if (before?.seen.number !== seen.number || before.seen.text !== seen.text) {
      this.#watched.set(folder, { seen, looks: 1, at: now });
      return 'held';
    }
    // Looks close together say nothing: the window had no time to move.
    if (now - before.at >= CHAT_LOCK.lookMs) {
      before.looks += 1;
      before.at = now;
    }
    return before.looks >= CHAT_LOCK.looks ? 'left' : 'held';
  }

  /** Makes the lock after the one that was seen. Nothing when another was faster. */
  async #follow(folder: string, seen: Seen): Promise<ChatLock | undefined> {
    const number = seen.number + 1;
    const path = lockIn(folder, number);
    const code = randomBytes(16).toString('hex');
    let handle: FileHandle;
    try {
      handle = await open(path, TO_MAKE, 0o600);
    } catch (error) {
      await this.#leave(folder, number);
      if (codeOf(error) === 'EEXIST' || isGone(error)) {
        return undefined;
      }
      throw error;
    }
    let sure = false;
    try {
      const text = `held ${'0'.repeat(10)} ${code} ${String(this.#here.pid)} ${this.#here.machine}\n`;
      const { bytesWritten } = await handle.write(text, 0);
      sure = bytesWritten === text.length && (await this.#isNext(folder, seen));
    } finally {
      if (!sure) {
        await handle.close().catch(() => undefined);
        await unlink(path).catch(() => undefined);
        await this.#leave(folder, number);
      }
    }
    if (!sure) {
      return undefined;
    }
    this.#watched.delete(folder);
    await this.#clear(folder, number);
    return new ChatLock(folder, number, code, handle, (ms, work) => this.#here.every(ms, work));
  }

  /** Removes the folder when number 1 was not made in it, so that the next window can begin again. It stays when it is not empty. */
  async #leave(folder: string, number: number): Promise<void> {
    if (number === 1) {
      await rmdir(folder).catch(() => undefined);
    }
  }

  /** Whether the lock that was just made comes right after the one that was seen. */
  async #isNext(folder: string, seen: Seen): Promise<boolean> {
    if (seen.number === 0) {
      // There was none to look at again. A window that was held up since it
      // made the folder may have been taken for gone: this must be the only one.
      return (await numbersIn(folder)).length === 1;
    }
    const now = await textOf(lockIn(folder, seen.number));
    if (now === undefined) {
      return false;
    }
    // The window before may have let go meanwhile, or only now have written who it is.
    const code = codeIn(seen.text);
    return code === undefined || codeIn(now) === code || now.startsWith(FREE);
  }

  /**
   * Removes the locks before a number, the lowest first. It ends at one that
   * stays: a number must never go while a lower one is there.
   */
  async #clear(folder: string, number: number): Promise<void> {
    try {
      for (const old of await numbersIn(folder)) {
        if (old < number) {
          await unlink(lockIn(folder, old));
        }
      }
    } catch {
      // The next window that takes the chat removes them.
    }
  }
}
