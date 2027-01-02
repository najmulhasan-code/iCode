import {
  type ContextSize,
  type StopReason,
  TOOL_STATES,
  type ThinkingNote,
  isChatId,
  isThinkingNote,
  type ToolState,
} from './chat.js';
import { type ImageRef, isImageRefs } from './images.js';

/**
 * Request from a client: a page of the chats the core saved for the folders
 * it was given at `initialize`, the latest first. No chat is read whole for
 * a list.
 */
export const CHATS_LIST_METHOD = 'chats/list';

/**
 * Request from a client: read a saved chat, check it, and make it a
 * conversation of this connection that goes on saving into the same chat.
 * A chat that is already a conversation here is refused as in use.
 */
export const CHATS_OPEN_METHOD = 'chats/open';

/**
 * Request from a client: delete a saved chat. A chat that is a conversation
 * of this connection is refused as in use while a reply runs; otherwise that
 * conversation ends with it. A chat that is being answered in another window
 * is refused as held. One that is already gone is answered as deleted.
 */
export const CHATS_DELETE_METHOD = 'chats/delete';

export const MAX_CHAT_TITLE = 200;

/** Where a list goes on: after this chat, in the order of the list. */
export interface ChatsCursor {
  readonly lastAt: number;
  readonly chatId: string;
}

export interface ChatsListParams {
  /** The `next` of the page before. Without it the list starts at the latest chat. */
  readonly after?: ChatsCursor;
}

/** One saved chat in a list. Nothing in it is checked: it is for showing a list. */
export interface SavedChatItem {
  readonly chatId: string;
  /** The beginning of the first thing the person wrote. Empty when nothing was. */
  readonly title: string;
  /** When it last changed, in milliseconds since 1970. */
  readonly lastAt: number;
  /** A window is writing in it. */
  readonly open?: true;
}

export interface ChatsListResult {
  readonly chats: readonly SavedChatItem[];
  /** Given when there are more chats after this page. */
  readonly next?: ChatsCursor;
}

export interface ChatsOpenParams {
  readonly chatId: string;
}

/**
 * What became of a message that was kept for after the reply: `next` when
 * the chat does not hold that it began, `started` when a later message of
 * the person is it, `dropped` when it was not needed any more, and `taken`
 * when the person took it back.
 */
export const PAST_SENT_STATES = ['next', 'started', 'dropped', 'taken'] as const;
export type PastSentState = (typeof PAST_SENT_STATES)[number];

/** A part of a past reply, in the order it came. */
export type PastPart =
  | { readonly kind: 'text'; readonly text: string }
  /** What the person sent while the reply was written, where the model read it. */
  | {
      readonly kind: 'sent';
      readonly text: string;
      readonly images?: readonly ImageRef[];
      /** What became of it, when the model kept it as a job of its own. */
      readonly state?: PastSentState;
    }
  | {
      readonly kind: 'tool';
      /** Numbered from 0 within the turn, in the order the tools were asked for. */
      readonly call: number;
      readonly name: string;
      readonly target?: string;
      readonly state: ToolState;
      readonly summary?: string;
      readonly output?: string;
    };

const PAST_NOTICES = [
  'interrupted',
  'outcome-unknown',
  'open',
  'not-saved',
  'last-damaged',
  'damaged',
  'newer',
  'images-refused',
] as const;
export type PastNotice = (typeof PAST_NOTICES)[number];

/**
 * What a saved chat shows of one past turn, in order: what the person
 * wrote, then how the turn went.
 */
export type PastEntry =
  /** `at`: when it was sent, in milliseconds since 1970 in UTC, when the chat holds that. */
  | {
      readonly kind: 'user';
      readonly text: string;
      readonly at?: number;
      readonly images?: readonly ImageRef[];
    }
  | {
      readonly kind: 'reply';
      readonly parts: readonly PastPart[];
      /** How the last reply of the turn stopped. Without it the turn broke off. */
      readonly stopReason?: StopReason;
      readonly elapsedMs?: number;
      readonly thinking?: readonly ThinkingNote[];
    }
  /** A turn that failed, by the kind of its failure: the client finds the words. */
  | { readonly kind: 'error'; readonly failure: string; readonly elapsedMs?: number }
  /**
   * - `interrupted`: the turn ended before its reply did, as when the
   *   editor closed.
   * - `outcome-unknown`: a copied chat in which the turn was running.
   * - `open`: the turn is still running in another window.
   * - `not-saved`: saving stopped in this turn, for the reason `why`.
   * - `last-damaged`: what was written last cannot be read, and is left out.
   * - `damaged`: what was written from here on cannot be read.
   * - `newer`: what was written from here on is a newer iCode's to read.
   * - `images-refused`: the provider refused images, and the model answered without them.
   */
  | {
      readonly kind: 'notice';
      readonly notice: PastNotice;
      readonly why?: string;
    };

export interface ChatsOpenResult {
  /** Names the conversation in later requests on this connection. */
  readonly conversationId: string;
  readonly entries: readonly PastEntry[];
  /** The size of the conversation after its last kept turn, when it is known. */
  readonly context?: ContextSize;
  /**
   * Whether what is said next is saved into the same chat. `stopped` gives
   * the reason saving stopped for this chat: the conversation goes on in
   * memory only.
   */
  readonly saving: { readonly state: 'on' } | { readonly state: 'stopped'; readonly why: string };
  /**
   * Another window is answering in the chat. A message sent here all the
   * same takes the chat from it, and its reply stops.
   */
  readonly elsewhere?: true;
}

export interface ChatsDeleteParams {
  readonly chatId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCursor(value: unknown): value is ChatsCursor {
  return isRecord(value) && isTime(value.lastAt) && isChatId(value.chatId);
}

export function isChatsListParams(value: unknown): value is ChatsListParams | undefined {
  return (
    value === undefined || (isRecord(value) && (value.after === undefined || isCursor(value.after)))
  );
}

export function isChatsListResult(value: unknown): value is ChatsListResult {
  return (
    isRecord(value) &&
    Array.isArray(value.chats) &&
    value.chats.every(
      (item: unknown) =>
        isRecord(item) &&
        isChatId(item.chatId) &&
        typeof item.title === 'string' &&
        item.title.length <= MAX_CHAT_TITLE &&
        isTime(item.lastAt) &&
        (item.open === undefined || item.open === true),
    ) &&
    (value.next === undefined || isCursor(value.next))
  );
}

export function isChatsOpenParams(value: unknown): value is ChatsOpenParams {
  return isRecord(value) && isChatId(value.chatId);
}

export function isChatsDeleteParams(value: unknown): value is ChatsDeleteParams {
  return isRecord(value) && isChatId(value.chatId);
}

function isPastPart(value: unknown): value is PastPart {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === 'text') {
    return typeof value.text === 'string';
  }
  if (value.kind === 'sent') {
    return (
      typeof value.text === 'string' &&
      (value.images === undefined || isImageRefs(value.images)) &&
      (value.state === undefined || PAST_SENT_STATES.includes(value.state as PastSentState))
    );
  }
  return (
    value.kind === 'tool' &&
    isTime(value.call) &&
    typeof value.name === 'string' &&
    TOOL_STATES.includes(value.state as ToolState) &&
    (value.target === undefined || typeof value.target === 'string') &&
    (value.summary === undefined || typeof value.summary === 'string') &&
    (value.output === undefined || typeof value.output === 'string')
  );
}

function isPastEntry(value: unknown): value is PastEntry {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.kind) {
    case 'user':
      return (
        typeof value.text === 'string' &&
        (value.at === undefined || isTime(value.at)) &&
        (value.images === undefined || isImageRefs(value.images))
      );
    case 'reply':
      return (
        Array.isArray(value.parts) &&
        value.parts.every(isPastPart) &&
        (value.thinking === undefined ||
          (Array.isArray(value.thinking) && value.thinking.every(isThinkingNote)))
      );
    case 'error':
      return typeof value.failure === 'string';
    case 'notice':
      return PAST_NOTICES.includes(value.notice as PastNotice);
    default:
      return false;
  }
}

export function isChatsOpenResult(value: unknown): value is ChatsOpenResult {
  if (!isRecord(value) || typeof value.conversationId !== 'string') {
    return false;
  }
  const saving = value.saving;
  return (
    Array.isArray(value.entries) &&
    value.entries.every(isPastEntry) &&
    isRecord(saving) &&
    (saving.state === 'on' || (saving.state === 'stopped' && typeof saving.why === 'string')) &&
    (value.elsewhere === undefined || value.elsewhere === true)
  );
}
