import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { type ChatGroup, checkFolders, folderOf, isChatName } from './chatFile.js';
import { inside } from '../storage.js';

// Says that a window writes in a chat, so that two do not answer in it at
// once: one small file beside the chat, which is there for as long as that
// window writes. It says whose it is, and counts up.
//
// The chat does not depend on it. Looking at the file and writing to it are
// two steps, so two windows that take a chat in the same moment can both have
// it until they look again, and then the one that wrote last has it. What
// they write meanwhile is put in order by the chat file, which answers the
// window that came second with `conflict`.
//
// Clocks are not compared. A window is taken for gone when its process is,
// or when its count stood still in several looks. So a computer that slept,
// or whose clock was set, takes no chat from anyone.

/** How the name of the file ends that says who writes in a chat. */
export const CHAT_LOCK_END = '.lock';

export const CHAT_LOCK = {
  /** How often a window that writes in a chat counts up. */
  beatMs: 10_000,
  /** A look counts when this much passed since the last that did. A little less than between two beats. */
  lookMs: 9_000,
  /** After so many looks that found the same, the window is taken for gone. */
  looks: 4,
} as const;

/** What a chat is for a window that wants to write in it. */
export type ChatUse =
  /** No window writes in it. */
  | 'free'
  /** A window writes in it, or did a moment ago. */
  | 'held'
  /** The window that wrote in it is gone, or stood still for some looks. */
  | 'left';

export type TakeOutcome =
  | { readonly outcome: 'done'; readonly value: ChatLock }
  /** Another window writes in it. */
  | { readonly outcome: 'held' }
  /** The disk failed, or a link or a folder is where the file must be. */
  | { readonly outcome: 'failed' };

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
/** Whether a file is there and may not be read, for now or for good. */
const isShut = (error: unknown): boolean =>
  ['EACCES', 'EPERM', 'EBUSY'].includes(String(codeOf(error)));

/** What the file holds, or nothing when it is not there. */
function textIn(path: string): string | undefined {
  try {
    // A link is not followed: what it leads to is no lock.
    if (!lstatSync(path).isFile()) {
      throw new Error('the lock is no file');
    }
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (codeOf(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/**
 * This computer, and the space its process numbers belong to where the
 * system has more than one: in a container the same number is another process.
 */
function thisPlace(): string {
  let space = '';
  try {
    space = readlinkSync('/proc/self/ns/pid');
  } catch {
    // Only Linux has it.
  }
  return `${hostname()} ${space}`;
}

/** Whether the window that wrote a lock is certain to be gone. */
function isGone(text: string): boolean {
  const [, pid, place] = /^\S+ \d+ (\d+) (.*)\n$/.exec(text) ?? [];
  if (place !== thisPlace()) {
    return false;
  }
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    // A process that may not be asked about is there.
    return codeOf(error) === 'ESRCH';
  }
}

/** A chat that this window writes in, until it lets go or another window takes it. */
export class ChatLock {
  readonly #path: string;
  readonly #code = randomBytes(16).toString('hex');
  readonly #timer: NodeJS.Timeout;
  readonly #released: Set<string>;
  #count = 0;

  /**
   * Made by `ChatLocks`, where no other lock is.
   *
   * @param released Gets the code of this lock once it is let go.
   * @throws Error when it cannot be written.
   */
  constructor(path: string, released: Set<string>) {
    this.#path = path;
    this.#released = released;
    // Of windows that find a chat free, only one can make the file.
    try {
      this.#write('wx');
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') {
        // On a full disk an empty file stays, which would look like a window.
        rmSync(path, { force: true });
      }
      throw error;
    }
    this.#timer = setInterval(() => {
      this.#beat();
    }, CHAT_LOCK.beatMs);
    // A window that ends does not wait for it.
    this.#timer.unref();
  }

  /** Whether the chat is still this window's. To be asked before each write. */
  mine(): boolean {
    try {
      const mine = textIn(this.#path)?.startsWith(this.#code) ?? false;
      if (!mine) {
        clearInterval(this.#timer);
      }
      return mine;
    } catch {
      // Another program holds the file for the moment. No window took it.
      return true;
    }
  }

  /** Lets go of the chat. When another window has it now, that keeps it. */
  letGo(): void {
    clearInterval(this.#timer);
    this.#released.add(this.#code);
    try {
      if (this.mine()) {
        // On Windows another program can hold the file for a moment. It is
        // tried again only together with `recursive`.
        rmSync(this.#path, { force: true, recursive: true, maxRetries: 3, retryDelay: 20 });
      }
    } catch {
      // It then counts as left once this window is gone, or after some looks.
    }
  }

  #beat(): void {
    try {
      if (this.mine()) {
        this.#count += 1;
        // Over what is there: emptied first, it would be lost on a full disk.
        this.#write('r+');
      }
    } catch {
      // The next beat comes before another window takes the chat for left.
    }
  }

  #write(flag: 'wx' | 'r+'): void {
    const text = `${this.#code} ${String(this.#count)} ${String(process.pid)} ${thisPlace()}\n`;
    writeFileSync(this.#path, text, { flag, mode: 0o600 });
  }
}

/** The locks of chats as one window sees them. It remembers what it saw, so a window has one of it. */
export class ChatLocks {
  /** What was last seen of chats that are held, in how many looks, and when the last of them was. */
  readonly #seen = new Map<string, { text: string; looks: number; at: number }>();
  /** The codes of the locks this window let go. One of them can stay when its file could not be removed. */
  readonly #released = new Set<string>();

  /**
   * What a chat is now. To find out that a window hangs, it is asked again
   * every ten seconds or so.
   *
   * @throws Error when the disk does not tell, or no chat can have the name.
   */
  async look(group: ChatGroup, name: string): Promise<ChatUse> {
    if (!isChatName(name)) {
      throw new Error('not the name of a chat');
    }
    await checkFolders(group);
    const path = this.#pathOf(group, name);
    let text: string | undefined;
    try {
      text = textIn(path);
    } catch (error) {
      if (isShut(error)) {
        // Nothing tells whether its window still counts up.
        return 'held';
      }
      throw error;
    }
    if (text === undefined) {
      this.#seen.delete(path);
      return 'free';
    }
    if (isGone(text) || this.#released.has(text.split(' ')[0] ?? '')) {
      return 'left';
    }
    const now = performance.now();
    const last = this.#seen.get(path);
    if (last?.text !== text) {
      this.#seen.set(path, { text, looks: 1, at: now });
      return 'held';
    }
    // Looks close together say nothing: the window had no time to count up.
    if (now - last.at >= CHAT_LOCK.lookMs) {
      last.looks += 1;
      last.at = now;
    }
    return last.looks >= CHAT_LOCK.looks ? 'left' : 'held';
  }

  /**
   * Takes a chat to write in it. The chat is to be read after this, since
   * another window may have written until now.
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
      const use = await this.look(group, name);
      if (use === 'held' && !evenHeld) {
        return { outcome: 'held' };
      }
      const path = this.#pathOf(group, name);
      if (use !== 'free') {
        rmSync(path, { force: true });
      }
      return { outcome: 'done', value: new ChatLock(path, this.#released) };
    } catch (error) {
      return { outcome: codeOf(error) === 'EEXIST' ? 'held' : 'failed' };
    }
  }

  #pathOf(group: ChatGroup, name: string): string {
    return inside(folderOf(group), `${name}${CHAT_LOCK_END}`);
  }
}
