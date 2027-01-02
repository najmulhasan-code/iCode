import type { RulesInUse, TurnFile } from '@icode/protocol';
import type { ChatActivity, ChatEntry, ContextState } from '../panelProtocol';
import type { ChatLine, TurnRef } from './chatSession';
import type { ReplyPart, SentPart } from './replyParts';
import { type ReturnedText, wordsOf } from './shownWaiting';

// What the extension keeps about one chat: what it shows, its unsent text,
// the reply it is writing, and the messages that wait for that reply.

/**
 * The reply a chat is writing: what it has come to, for a page that shows
 * the chat later, and the way to its waiting changes.
 */
export interface RunningReply {
  readonly id: number;
  /** The person stopped it. What they send from then on is for the next reply. */
  stopped: boolean;
  /** The message it answers. */
  readonly text: string;
  /** The engine has the message in the saved chat. */
  saved?: true;
  /** When it was accepted, on the clock that only moves forward. */
  readonly started: number;
  /** The reply so far in the order things happened: its text and its tool requests. */
  parts: readonly ReplyPart[];
  /**
   * The model's thinking, block by block in the order it started. Each
   * block starts once and ends once.
   */
  readonly blocks: Map<
    number,
    { summary: string; from: number; elapsedMs?: number; afterCall: number }
  >;
  /** Whether a change or a command of the reply waits for the person. */
  readonly waiting: () => boolean;
  /**
   * The message the person wrote while the command or the change of one tool
   * request waited for them. Gives whether it was taken as the answer: it is
   * not when that request does not wait.
   */
  readonly say: (call: number, text: string) => boolean;
  /** The tool request the person is asked about now, if any. */
  readonly asking: () => number | undefined;
  /** The engine took a message the person sent meanwhile, and knows it by this number. */
  readonly added: (item: SentItem, message: number) => void;
  /** Waits for something asked of the engine about such a message before the reply counts as ended. */
  readonly awaits: (asked: Promise<void>) => void;
  /** The person switched the mode in this chat. */
  readonly modeChanged: () => void;
  /** Nothing more is accepted for this request. */
  readonly end: () => void;
}

/** A message the person sent while a reply was written, for as long as it waits. */
export interface SentItem {
  /** The number it is known by in its chat. */
  readonly key: number;
  readonly text: string;
  state: 'unread' | 'next';
  /** The number the engine knows it by, once it took it. */
  message?: number;
  /** Settles once the engine said whether it took it. */
  asked: Promise<void>;
  /** It was sent after the person stopped the reply, so it begins the next one. */
  afterStop?: true;
  /** The person asked for it back, to change it or to be rid of it. */
  leaving?: 'edit' | 'remove';
  /** The person asked for it back when the model had read it already. */
  late?: true;
}

/** How a message the model read is shown in the reply. */
export function sentPart({ key, text, late }: SentItem, state?: SentPart['state']): SentPart {
  return {
    kind: 'sent',
    key,
    text,
    ...(state === undefined ? {} : { state }),
    ...(late === undefined ? {} : { late }),
  };
}

/** Messages in the order they were sent. */
export const inOrder = <T extends { readonly key: number }>(items: readonly T[]): readonly T[] =>
  items.toSorted((one, other) => one.key - other.key);

export interface ChatRecord {
  readonly key: number;
  readonly entries: ChatEntry[];
  draft: string;
  /**
   * Text of messages that were not sent, by request number, kept until the
   * page reports that it put the text back into the composer.
   */
  readonly returns: Map<number, ReturnedText>;
  /** The chat's own line to the engine, with its conversation once it has one. */
  line: ChatLine;
  /** The reply that is being written, while one is. */
  running: RunningReply | undefined;
  /**
   * What the person sent while a reply is written, until the model reads it
   * or it begins a reply of its own. Empty while no reply is written.
   *
   * It is kept here and not in the page: the reply goes on without a page,
   * and so does what waits for it. It is given to the engine at once, for
   * the model to read between two steps. When the reply ends, what was not
   * read begins the next one, and after it each message the model kept for
   * later. When it is stopped or fails, all that waits goes back to the
   * composer.
   */
  sent: SentItem[];
  /** The highest number of a message that was sent while a reply was written. */
  lastSent: number;
  /**
   * A reply was begun here by itself, and the page has sent nothing since
   * that began another. What it sends next can have left before it heard.
   */
  beganHere?: boolean;
  /** The chat is being deleted: nothing more begins in it. */
  leaving?: boolean;
  /** Settles when the reply that was written last has ended and been recorded. */
  done: Promise<void>;
  /** What the page and the editor were last told the chat is doing. */
  told?: ChatActivity | undefined;
  /** When something was last written in it, in milliseconds since 1970. Looking at it does not count. */
  lastUsed: number;
  /** The host the last message of the chat went to. */
  sentTo?: string;
  lost: boolean;
  /** Why it cannot be continued, when that is not a restart of the engine. */
  lostWords?: string;
  /** How full the context is, once a reply has ended. */
  context: ContextState | undefined;
  /**
   * The replies that changed files, by the number their notes carry: the
   * turn in the engine, and the files as the page has them listed.
   */
  readonly changed: Map<number, { readonly turn: TurnRef; files: readonly TurnFile[] }>;
  /** A reply of it changed files: the engine keeps how they were for as long as it has the conversation. */
  changedFiles: boolean;
  /** The saved chat the engine keeps it in, once the engine said so. */
  savedId: string | undefined;
  /** Why the chat is not saved, as the engine said with its last answer, when it is not. */
  notSaved?: string | undefined;
  /** Another window took the chat over: it saves the chat from then on. */
  taken?: boolean;
  /**
   * Opened while another window wrote a reply in it. Before a message goes,
   * it is opened again, since that reply went on.
   */
  theirs?: boolean;
  /** The person was told that sending stops the reply of the other window. */
  toldTheirs?: boolean;
  /** The project rules the engine gave the model with its last answer, when there were any. */
  rules?: RulesInUse | undefined;
}

/** The first message of a chat, which names it. None while nothing in it was answered. */
export function firstMessage(record: ChatRecord): string | undefined {
  return record.entries.find((entry) => entry.kind === 'user')?.text;
}

/** Text taken back from a request goes before what the composer already holds. */
export function joinDraft(text: string, draft: string): string {
  return draft === '' ? text : `${text}\n${draft}`;
}

/** The unsent text of a chat, with the text of messages not yet given back to the page. */
export function fullDraft(record: ChatRecord): string {
  const words = wordsOf(inOrder([...record.returns.values()]));
  return words === '' ? record.draft : joinDraft(words, record.draft);
}

/** Keeps the text of returned messages in the draft itself. */
export function foldReturns(record: ChatRecord): void {
  record.draft = fullDraft(record);
  record.returns.clear();
}

/** The page reports its unsent text, and which returned messages that text now holds. */
export function applyDraft(record: ChatRecord, text: string, returned: unknown): void {
  record.draft = text;
  if (Array.isArray(returned)) {
    for (const id of returned) {
      if (typeof id === 'number') {
        record.returns.delete(id);
      }
    }
  }
}
