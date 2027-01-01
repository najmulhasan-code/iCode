import type { ChatActivity, ChatListItem } from '../panelProtocol';

/** A chat as the chat list shows it. */
export interface ChatSummary {
  readonly key: number;
  /** The first message, or the unsent text when nothing was sent. */
  readonly text: string;
  /** When it was last used, in milliseconds since 1970. */
  readonly lastUsed: number;
  readonly current: boolean;
  /** Nothing was sent in it: it holds only unsent text. */
  readonly notSent: boolean;
  /** iCode's engine has lost its history, so it can be read but not continued. */
  readonly lost: boolean;
  /**
   * Another window is in it: `working`, it writes a reply in it; `taken`,
   * it took this window's chat over.
   */
  readonly elsewhere?: 'working' | 'taken';
  /** A saved chat, not the current one, that may be deleted. */
  readonly deletable?: boolean;
  /** Set while a reply of the chat is being written, or waits for the person. */
  readonly state?: ChatActivity;
}

/** The longest name a chat gets in the list, in characters. */
const TITLE_LENGTH = 60;

/** The name of a chat in the list: its text on one line, cut to a length that fits. */
export function chatTitle(chat: ChatSummary): string {
  const line = chat.text.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : line;
}

function plural(count: number, unit: string): string {
  return `${String(count)} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** How long ago something happened, in words. */
export function timeAgo(then: number, now: number): string {
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return plural(minutes, 'minute');
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return plural(hours, 'hour');
  }
  return plural(Math.floor(hours / 24), 'day');
}

/** The words shown under a chat's name: when it was used, and what state it is in. */
export function chatDescription(chat: ChatSummary, now: number): string {
  const parts = [chat.current ? 'current' : timeAgo(chat.lastUsed, now)];
  if (chat.notSent) {
    parts.push('not sent');
  }
  if (chat.lost) {
    parts.push('cannot be continued');
  }
  if (chat.elsewhere === 'working') {
    parts.push('working in another window');
  } else if (chat.elsewhere === 'taken') {
    parts.push('taken over by another window');
  }
  return parts.join(', ');
}

/** The rows of the chat list, in the order given. */
export function chatListItems(chats: readonly ChatSummary[], now: number): ChatListItem[] {
  return chats.map((chat) => ({
    key: chat.key,
    title: chatTitle(chat),
    description: chatDescription(chat, now),
    ...(chat.deletable === true ? { deletable: true as const } : {}),
    ...(chat.state === undefined ? {} : { state: chat.state }),
  }));
}
