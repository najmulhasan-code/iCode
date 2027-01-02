import { lstat, open, readdir, rm } from 'node:fs/promises';
import {
  type ChatsCursor,
  type ChatsListResult,
  MAX_CHAT_TITLE,
  type SavedChatItem,
} from '@icode/protocol';
import {
  CHAT_FILE_END,
  type ChatFileRefusal,
  type ChatGroup,
  TO_READ,
  checkFolders,
  folderOf,
  forceFolder,
  isChatName,
  refusalOf,
} from './chatFile.js';
import { deleteImages } from './chatImages.js';
import { CHAT_LOCK_END, type ChatLocks } from './chatLock.js';
import { inside } from '../storage.js';

// The chats of one group: which there are, and how one is deleted. The files
// are all there is. Nothing beside them keeps a list, so none can be wrong.

const PAGE = 100;
/** How much of a chat is read for its title, which is in its first line. */
const TITLE_BYTES = 16 * 1024;

const isMissing = (error: unknown): boolean => refusalOf(error) === 'missing';

/** What the person wrote first, as one line. Empty when the first line cannot be read. */
async function titleIn(path: string): Promise<string> {
  const handle = await open(path, TO_READ);
  let begins: string;
  try {
    const bytes = new Uint8Array(TITLE_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, TITLE_BYTES, 0);
    begins = Buffer.from(bytes.subarray(0, bytesRead)).toString('utf8');
  } finally {
    await handle.close();
  }
  let title: unknown;
  try {
    const first = JSON.parse(begins.split('\n', 1)[0] ?? '') as {
      body?: { title?: unknown };
    } | null;
    title = first?.body?.title;
  } catch {
    // Listed all the same: opened, the chat says what is wrong with it.
  }
  const words = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  // Never cut inside a character.
  return words.slice(0, MAX_CHAT_TITLE).replace(/[\uD800-\uDBFF]$/, '');
}

/** The order of a list: the chat that was written last first. */
const inOrder = (a: ChatsCursor, b: ChatsCursor): number =>
  b.lastAt - a.lastAt || (a.chatId < b.chatId ? 1 : a.chatId > b.chatId ? -1 : 0);

/**
 * The chats of a group in pages, the one that was written last first.
 *
 * The folder is looked at when a list begins, and the pages that follow keep
 * to what was found. With thousands of chats a look takes long, and one for
 * each page would take the time of all of them. And a chat that is written to
 * meanwhile moves to the front: looked at again, it would be in no page.
 */
export class ChatList {
  readonly #group: ChatGroup;
  readonly #locks: ChatLocks;
  /** What the last look found, until its last page was given. */
  #found: { readonly order: readonly ChatsCursor[]; readonly locked: ReadonlySet<string> } = {
    order: [],
    locked: new Set(),
  };

  constructor(group: ChatGroup, locks: ChatLocks) {
    this.#group = group;
    this.#locks = locks;
  }

  /**
   * @param after Where the page before ended. Without it a list begins.
   * @throws Error when the folder cannot be read.
   */
  async page(after?: ChatsCursor): Promise<ChatsListResult> {
    if (after === undefined || this.#found.order.length === 0) {
      this.#found = await this.#look();
    }
    const { order, locked } = this.#found;
    const from = after === undefined ? 0 : order.findIndex((chat) => inOrder(after, chat) < 0);
    const page = from === -1 ? [] : order.slice(from, from + PAGE);
    const last = page.at(-1);
    const more = last !== undefined && last !== order.at(-1);
    if (!more) {
      this.#found = { order: [], locked };
    }
    const chats = await Promise.all(page.map((chat) => this.#item(chat, locked)));
    return { chats: chats.flat(), ...(more ? { next: last } : {}) };
  }

  async #look(): Promise<{ order: ChatsCursor[]; locked: Set<string> }> {
    let names: string[];
    try {
      await checkFolders(this.#group);
      names = await readdir(folderOf(this.#group));
    } catch (error) {
      if (isMissing(error)) {
        // The folder comes with the first chat.
        return { order: [], locked: new Set() };
      }
      throw error;
    }
    const found = await Promise.all(
      names
        .filter((name) => name.endsWith(CHAT_FILE_END))
        .map((name) => name.slice(0, -CHAT_FILE_END.length))
        .filter(isChatName)
        .map(async (chatId) => {
          // One that was deleted since the names were read, or cannot be looked at, is left out.
          const stats = await lstat(this.#pathOf(chatId)).catch(() => undefined);
          // An empty file is what a crash left of a chat that was being made.
          return stats?.isFile() === true && stats.size > 0
            ? [{ chatId, lastAt: Math.max(0, Math.floor(stats.mtimeMs)) }]
            : [];
        }),
    );
    return {
      order: found.flat().sort(inOrder),
      locked: new Set(names.filter((name) => name.endsWith(CHAT_LOCK_END))),
    };
  }

  /** A chat as the list shows it. None when it was deleted since the look. */
  async #item(chat: ChatsCursor, locked: ReadonlySet<string>): Promise<SavedChatItem[]> {
    try {
      const title = await titleIn(this.#pathOf(chat.chatId));
      const open =
        locked.has(`${chat.chatId}${CHAT_LOCK_END}`) &&
        (await this.#locks.look(this.#group, chat.chatId)) === 'held';
      return [{ ...chat, title, ...(open ? { open } : {}) }];
    } catch (error) {
      // One that is held by another program for the moment is there all the same.
      return isMissing(error) ? [] : [{ ...chat, title: '' }];
    }
  }

  #pathOf(chatId: string): string {
    return inside(folderOf(this.#group), `${chatId}${CHAT_FILE_END}`);
  }
}

/**
 * Deletes a chat for good, and its images after it: what is left when that fails
 * is no chat, and never a chat without its images. One that is gone already is
 * answered as deleted. One that another window writes in is left as it is.
 */
export async function deleteChat(
  group: ChatGroup,
  locks: ChatLocks,
  name: string,
): Promise<'done' | 'held' | ChatFileRefusal> {
  if (!isChatName(name)) {
    return 'missing';
  }
  const path = inside(folderOf(group), `${name}${CHAT_FILE_END}`);
  try {
    await checkFolders(group);
    // What is removed below is this one file and the images beside it.
    if (!(await lstat(path)).isFile()) {
      return 'failed';
    }
    const taken = await locks.take(group, name);
    // A full disk has no room for the lock. The chat can be deleted all the
    // same, to make room, when no other window writes in it.
    if (
      taken.outcome === 'held' ||
      (taken.outcome === 'failed' && (await locks.look(group, name)) === 'held')
    ) {
      return 'held';
    }
    try {
      // On Windows another program can hold the file for a moment. It is
      // tried again only together with `recursive`.
      await rm(path, { recursive: true, maxRetries: 5, retryDelay: 50 });
      await forceFolder(folderOf(group));
      await deleteImages(group, name);
    } finally {
      if (taken.outcome === 'done') {
        taken.value.letGo();
      }
    }
    return 'done';
  } catch (error) {
    if (isMissing(error)) {
      // Its images can have stayed when it was deleted before.
      await deleteImages(group, name).catch(() => undefined);
      return 'done';
    }
    return refusalOf(error);
  }
}
