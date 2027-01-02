import { type ChatRecord, firstMessage, fullDraft, inOrder } from './chatRecord';
import { allOf } from './shownWaiting';

// What a window keeps of its chats until it starts again: which chat each
// place showed, and what the person wrote that was not sent. The chats
// themselves are saved by the engine. This is kept by the editor, in the state
// it has for the workspace, and nowhere else: it can hold private words.

/** One chat as it is kept. */
export interface KeptChat {
  /** The saved chat it is. None for a chat that is not saved, of which only the words are kept. */
  readonly chatId?: string;
  /** What the person wrote in it that was not sent, or was sent and not taken yet. */
  readonly text?: string;
  /** There were images with it. They are not kept. */
  readonly images?: true;
  /** A reply was being written in it. */
  readonly running?: true;
  /** Its first message, cut to the length of a name. */
  readonly title?: string;
  readonly lastUsed: number;
}

/** The chat of a tab. */
export interface KeptTab extends KeptChat {
  readonly type: string;
  /** The column of the window the tab was in. */
  readonly column?: number | undefined;
}

/** What one window keeps. */
export interface KeptChats {
  readonly side: KeptChat;
  /** The chats in tabs, each by the type of its tab, which the editor brings back with it. */
  readonly tabs: readonly KeptTab[];
  /** Chats that no place showed, with unsent words or a reply that was being written. */
  readonly others: readonly KeptChat[];
}

/** Where it is kept between starts. */
export interface KeptChatsStore {
  readonly read: () => unknown;
  readonly keep: (chats: KeptChats) => PromiseLike<void>;
}

const MAX_TITLE = 100;

export function keptOf(record: ChatRecord): KeptChat {
  const { running, savedId } = record;
  const waiting = inOrder(record.sent).filter(({ leaving }) => leaving !== 'remove');
  const unsent = [
    // Not yet in the saved chat: with the window it would be gone.
    ...(running === undefined || running.saved === true ? [] : [running]),
    ...waiting,
    fullDraft(record),
  ];
  const { text } = allOf(unsent.filter((one) => one.text.trim() !== ''));
  const title = firstMessage(record)?.slice(0, MAX_TITLE);
  return {
    ...(savedId === undefined ? {} : { chatId: savedId }),
    ...(text === '' ? {} : { text }),
    ...(unsent.some(({ images }) => images !== undefined) ? { images: true } : {}),
    ...(running === undefined ? {} : { running: true }),
    ...(title === undefined ? {} : { title }),
    lastUsed: record.lastUsed,
  };
}

function isKeptChat(value: unknown): value is KeptChat {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { chatId, text, images, running, title, lastUsed } = value as Record<string, unknown>;
  return (
    [chatId, text, title].every((one) => one === undefined || typeof one === 'string') &&
    (images === undefined || images === true) &&
    (running === undefined || running === true) &&
    Number.isFinite(lastUsed)
  );
}

function isKeptTab(value: unknown): value is KeptTab {
  if (!isKeptChat(value)) {
    return false;
  }
  const { type, column } = value as { type?: unknown; column?: unknown };
  return typeof type === 'string' && (column === undefined || typeof column === 'number');
}

/** What was kept, when it has the form of it. What another version kept in another form is left alone. */
export function readKept(value: unknown): KeptChats | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { side, tabs, others } = value as Record<string, unknown>;
  return isKeptChat(side) &&
    Array.isArray(tabs) &&
    tabs.every(isKeptTab) &&
    Array.isArray(others) &&
    others.every(isKeptChat)
    ? { side, tabs, others }
    : undefined;
}

/** How long a change may wait to be kept, so that not every letter is written by itself. */
const WRITE_AFTER_MS = 250;

/** Writes what a window keeps, soon after it changed. */
export class KeptChatsWriter {
  readonly #store: KeptChatsStore;
  #written = '';
  #next: KeptChats | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(store: KeptChatsStore) {
    this.#store = store;
  }

  /** What is to be kept from now on. */
  note(chats: KeptChats): void {
    if (this.#closed) {
      return;
    }
    this.#next = chats;
    this.#timer ??= setTimeout(() => void this.#write(), WRITE_AFTER_MS);
  }

  /**
   * Writes what was noted and is not written yet, as the window closes. What
   * ends with the window, such as a reply, is not noted any more.
   */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#write();
  }

  async #write(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const chats = this.#next;
    this.#next = undefined;
    const text = chats === undefined ? this.#written : JSON.stringify(chats);
    if (chats === undefined || text === this.#written) {
      return;
    }
    this.#written = text;
    try {
      await this.#store.keep(chats);
    } catch {
      // Tried again with the next change.
      this.#written = '';
    }
  }
}
