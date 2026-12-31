/**
 * Saved chats in the form a client shows them: a row of the list, and the
 * past turns of an opened chat grouped the way the page draws a turn.
 */

import {
  MAX_CHAT_TITLE,
  type PastEntry,
  type PastPart,
  type SavedChatItem,
  type StopReason,
  type ThinkingNote,
} from '@icode/protocol';
import type { ListedChat } from './chatStore.js';
import type { DisplayEntry } from './sessionRecords.js';

/** A count or a time the list gives, unchecked, as one the protocol takes. */
function wholeOrZero(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** One saved chat as a list shows it. */
export function chatItem(listed: ListedChat): SavedChatItem {
  // One line, as a row shows it, and never cut inside a character.
  const words = (listed.first ?? '').replace(/\s+/g, ' ').trim();
  const cut = words.slice(0, MAX_CHAT_TITLE);
  return {
    chatId: listed.chat,
    title: /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut,
    turns: wholeOrZero(listed.turns),
    lastAt: wholeOrZero(listed.lastAt),
    ...(listed.open ? { open: true as const } : {}),
  };
}

/** A reply of a past turn while its parts are gathered. */
interface Gathering {
  readonly kind: 'reply';
  readonly parts: PastPart[];
  stopReason?: StopReason;
  elapsedMs?: number;
  thinking?: ThinkingNote[];
}

/**
 * The past turns of a chat, in order. Each turn is what the person wrote,
 * then one reply that holds, in the order they came, the text of each of
 * the model's replies and the tools they asked for. A failure or a notice
 * follows where it happened.
 */
export function pastEntries(display: readonly DisplayEntry[]): PastEntry[] {
  const entries: PastEntry[] = [];
  let turn: number | undefined;
  let reply: Gathering | undefined;
  /** The number of the next tool of the turn. */
  let call = 0;
  /** The reply of the turn, begun when the turn has none since its last other entry. */
  const replyOf = (): Gathering => {
    if (reply === undefined) {
      reply = { kind: 'reply', parts: [] };
      entries.push(reply);
    }
    return reply;
  };
  for (const entry of display) {
    if (entry.turn !== turn) {
      turn = entry.turn;
      reply = undefined;
      call = 0;
    }
    switch (entry.kind) {
      case 'user':
        reply = undefined;
        entries.push({
          kind: 'user',
          text: entry.text,
          ...(entry.at === undefined || wholeOrZero(entry.at) === 0 ? {} : { at: entry.at }),
        });
        break;
      case 'reply': {
        const gathering = replyOf();
        if (entry.text !== '') {
          gathering.parts.push({ kind: 'text', text: entry.text });
        }
        // The turn's last reply says how the turn stopped and how long it took.
        if (entry.stopReason !== undefined) {
          gathering.stopReason = entry.stopReason;
        }
        if (entry.elapsedMs !== undefined) {
          gathering.elapsedMs = entry.elapsedMs;
        }
        if (entry.thinking !== undefined) {
          // A reply's thinking comes before its tools: it follows those the turn asked for so far.
          const afterCall = call;
          gathering.thinking = [
            ...(gathering.thinking ?? []),
            ...entry.thinking.map((note) => ({ ...note, afterCall })),
          ];
        }
        break;
      }
      case 'tool':
        replyOf().parts.push({
          kind: 'tool',
          call,
          name: entry.name,
          ...(entry.target === undefined ? {} : { target: entry.target }),
          state: entry.state,
          ...(entry.summary === undefined ? {} : { summary: entry.summary }),
          ...(entry.output === undefined ? {} : { output: entry.output }),
        });
        call += 1;
        break;
      case 'sent':
        replyOf().parts.push({
          kind: 'sent',
          text: entry.text,
          ...(entry.state === undefined ? {} : { state: entry.state }),
        });
        break;
      case 'error':
        reply = undefined;
        entries.push({
          kind: 'error',
          failure: entry.failure,
          ...(entry.elapsedMs === undefined ? {} : { elapsedMs: entry.elapsedMs }),
        });
        break;
      case 'notice':
        reply = undefined;
        entries.push(
          entry.notice === 'not-saved'
            ? { kind: 'notice', notice: entry.notice, why: entry.why }
            : { kind: 'notice', notice: entry.notice },
        );
        break;
    }
  }
  return entries;
}
