import type { Drawing, ImageRef, StopReason } from '@icode/protocol';
import type { ChangedLines, ChangesNote } from './changes/shownChanges';
import type { ReplyPart, SentPart, ToolStep } from './chats/replyParts';
import type { ReturnedText, Said, WaitingNote } from './chats/shownWaiting';
import type { SaveEnd } from './drawing/pictureFile';
import type { KeysNote } from './keys/shownKeys';
import type { ModelAccess, ModelsNote } from './providers/pickList';

// The messages between the extension and the chat page, and what they carry.
// This file has no dependency on Node or on VS Code, so that the page, which
// runs in a browser, shares these types with the extension.

/** One row of the chat list in the panel. */
export interface ChatListItem {
  readonly key: number;
  readonly title: string;
  readonly description: string;
  /** Set for a saved chat that may be deleted from the list. */
  readonly deletable?: true;
  /** Set while a reply of the chat is being written, or waits for the person. */
  readonly state?: ChatActivity;
}

/** What the chat list still lacks: chats that are being read, or that could not be. */
export type OlderChats = 'coming' | 'failed';

/** What a chat is doing: writing a reply, or waiting for the person to answer it. */
export const CHAT_ACTIVITIES = ['working', 'waiting'] as const;
export type ChatActivity = (typeof CHAT_ACTIVITIES)[number];

/** One stretch of thinking of a reply that is still being written. It has no time until it has ended. */
export interface RunningThinking {
  readonly block: number;
  readonly summary: string;
  readonly elapsedMs?: number;
  /** How many tool requests the reply had asked for when this thinking began. */
  readonly afterCall?: number;
}

/**
 * A reply that is being written, as far as it has come, for a page that shows its
 * chat, with the message it answers.
 */
export interface RunningNote extends Said {
  /** The number of the request, which the pieces still to come carry. */
  readonly id: number;
  /** What was written and done so far, in order. */
  readonly parts: readonly ReplyPart[];
  readonly thinking: readonly RunningThinking[];
  /** How long it has run. */
  readonly elapsedMs: number;
}

/**
 * One stretch of thinking in a reply: the readable summary the provider gave,
 * which can be empty, and how long the thinking took, from the provider's
 * start signal to its end. The core measures it. The extension does when no
 * answer of the core arrives.
 */
export interface ThinkingNote {
  readonly summary: string;
  readonly elapsedMs: number;
  /** How many tool requests the reply had asked for when this thinking began. */
  readonly afterCall?: number;
}

/** How the person wants changes to their files made: at once, or each one shown first. */
export const CHANGE_MODES = ['auto', 'ask'] as const;
export type ChangeMode = (typeof CHANGE_MODES)[number];

/**
 * The first number of the requests and messages the extension begins by
 * itself. A page counts its own from one, and never gets here.
 */
export const OWN_NUMBERS = 2 ** 40;

/** Whether a value is a number a page gives its messages. */
export function isPageNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value < OWN_NUMBERS;
}

/**
 * One thing a chat shows, in order. A reply without a stop reason is the part
 * of a reply that was written before the request failed. `elapsedMs` is how
 * long the request took, from the moment the extension accepted the message
 * to its end, on a clock that cannot jump.
 */
export type ChatEntry =
  /** `at`: when it was sent, in milliseconds since 1970 in UTC, when that is known. */
  | ({ readonly kind: 'user'; readonly at?: number } & Said)
  | {
      readonly kind: 'reply';
      readonly text: string;
      readonly stopReason?: StopReason;
      readonly elapsedMs?: number;
      /** The model's thinking before and between the text, in order. Never part of the answer. */
      readonly thinking?: readonly ThinkingNote[];
      /**
       * The reply in the order things happened, when tools were asked for:
       * its text and its tool requests. `text` is then the text of these
       * parts together. Left out for a reply without tools.
       */
      readonly parts?: readonly ReplyPart[];
      /** What the reply changed in the files, when it changed any. */
      readonly changes?: ChangesNote;
    }
  | { readonly kind: 'error'; readonly text: string; readonly elapsedMs?: number }
  /** A quiet line about the chat itself, such as a reply of a saved chat that broke off. */
  | { readonly kind: 'notice'; readonly text: string };

/**
 * What is known about how full a chat's context is, once a reply has ended:
 * the engine's estimate, or that the last reply left it without one. An old
 * estimate is never passed on as the current one.
 */
export type ContextState =
  | { readonly kind: 'known'; readonly usedTokens: number; readonly limitTokens?: number }
  | { readonly kind: 'unavailable' };

/** The line that names the project rules (AGENTS.md) the model follows in a chat. */
export interface RulesLine {
  /** The names of the folders whose rules file the model follows, in order. The page opens one by its place here. */
  readonly folders: readonly string[];
  /** What else the person should know of the rules, in words. */
  readonly note?: string;
}

/** What can be done with a picture from its menu. */
export const PICTURE_ACTS = ['large', 'copy', 'png', 'svg'] as const;
export type PictureAct = (typeof PICTURE_ACTS)[number];

/** The person chose this in the menu of a picture, which the editor shows. Every page is told; one has it. */
export interface PictureAsked {
  readonly type: 'pictureAsked';
  readonly picture: string;
  readonly act: PictureAct;
}

/**
 * A message from the extension to the page. Every reply message names the
 * request it belongs to.
 */
export type PanelMessage =
  | { readonly type: 'text'; readonly id: number; readonly text: string }
  /**
   * The model started thinking, the next piece of the summary of its
   * thinking, or the end of that thinking with the time it took.
   */
  | {
      readonly type: 'thinking';
      readonly id: number;
      readonly block: number;
      readonly step: 'start';
      /** How many tool requests the reply had asked for when this thinking began. */
      readonly afterCall?: number;
    }
  | {
      readonly type: 'thinking';
      readonly id: number;
      readonly block: number;
      readonly step: 'text';
      readonly text: string;
    }
  | {
      readonly type: 'thinking';
      readonly id: number;
      readonly block: number;
      readonly step: 'end';
      readonly elapsedMs: number;
    }
  /** A tool the model asked for started, would change a file or run a command, or ended. */
  | ({ readonly type: 'tool'; readonly id: number } & ToolStep)
  /**
   * Which of these drawings of a reply could not be drawn? The page answers
   * with `drawn`, which names `ask`, whatever chat it shows by then.
   */
  | { readonly type: 'drawings'; readonly ask: number; readonly drawings: readonly Drawing[] }
  /** The model corrected a drawing: the reply as it is now, in order. */
  | { readonly type: 'redrawn'; readonly id: number; readonly parts: readonly ReplyPart[] }
  /** How the person has chosen that changes are made. Sent when a page opens and when it changes. */
  | { readonly type: 'mode'; readonly mode: ChangeMode }
  /** The size of text in chats that is set in VS Code, in pixels. Sent when a page opens and when it changes. */
  | { readonly type: 'textSize'; readonly px: number }
  /** Whether iCode can reach a model. Sent when a page opens and when it changes. */
  | { readonly type: 'access'; readonly access: ModelAccess }
  /** The list of models to show above the message box. */
  | { readonly type: 'models'; readonly models: ModelsNote }
  /** The list of models is shown in another page now, and closes in this one. */
  | { readonly type: 'modelsClosed' }
  /**
   * The saved keys. Sent when a page opens and when they change. With
   * `open`, the person asked for the list outside the page, and it is shown.
   */
  | { readonly type: 'keys'; readonly keys: KeysNote; readonly open?: true }
  /** The saved keys are not known yet, or could not be read. With `open`, the person asked for them. */
  | { readonly type: 'keysUnknown'; readonly failed?: true; readonly open?: true }
  | {
      readonly type: 'end';
      readonly id: number;
      readonly stopReason: StopReason;
      /** The reply in order, when tools were asked for. It replaces what the page gathered. */
      readonly parts?: readonly ReplyPart[];
      /** What the person should know of the reply, as a quiet line under it. */
      readonly notice?: string;
      /** How long the request took. */
      readonly elapsedMs?: number;
      /** The thinking of the whole reply, every block ended. It replaces what the page gathered. */
      readonly thinking?: readonly ThinkingNote[];
      /** Where the chat's context stands after this reply. */
      readonly context?: ContextState;
      /** What the reply changed in the files, when it changed any. */
      readonly changes?: ChangesNote;
      /** Why the chat is not saved, in words, when it is not. */
      readonly notSaved?: string;
      /** The project rules the model follows in the chat, when there are any. */
      readonly rules?: RulesLine;
    }
  /**
   * With `withdraw`, nothing came of the message: it was refused, the chat
   * can no longer be continued, or the request failed before anything of a
   * reply was there. Its text goes back into the composer.
   */
  | {
      readonly type: 'error';
      readonly id: number;
      readonly message: string;
      readonly withdraw?: true;
      /** How long the request took. Left out for a message that was never tried. */
      readonly elapsedMs?: number;
      /** The thinking done before the failure, every block ended. */
      readonly thinking?: readonly ThinkingNote[];
      /** What was written and done before the failure, in order, when tools were asked for. */
      readonly parts?: readonly ReplyPart[];
      /** Where the chat's context stands now, when the failure changed that. */
      readonly context?: ContextState;
      /** What was changed in the files before the failure, when anything was. */
      readonly changes?: ChangesNote;
      /** Why the chat is not saved, in words, when it is not. */
      readonly notSaved?: string;
      /** The project rules the model follows in the chat, when there are any. */
      readonly rules?: RulesLine;
    }
  /** The messages of chat `chat` that wait, all of them. With what the model read of them meanwhile. */
  | {
      readonly type: 'waiting';
      readonly chat: number;
      readonly waiting: WaitingNote;
      /** What changed among the messages the model read in request `id`. */
      readonly read?: { readonly id: number; readonly parts: readonly SentPart[] };
    }
  /**
   * The extension began a reply by itself in chat `chat`, with a message the
   * person had sent before. The page shows it as one it sent.
   */
  | ({
      readonly type: 'began';
      readonly chat: number;
      readonly id: number;
      readonly at: number;
      readonly waiting: WaitingNote;
    } & Said)
  /**
   * Messages the person had sent, in the order they were written, go back
   * into the composer of chat `chat`, before what is there. The page reports
   * `id` once it holds their text.
   */
  | {
      readonly type: 'back';
      readonly chat: number;
      readonly id: number;
      readonly items: readonly ReturnedText[];
      readonly waiting: WaitingNote;
      /** The person asked for it, to change it: the cursor goes with it. */
      readonly asked?: true;
      /** Why it was not sent, when it was turned away. */
      readonly why?: string;
    }
  | { readonly type: 'submit'; readonly text: string; readonly token: number }
  /**
   * Show this chat. The page answers with `switched`, naming `seq` and what was
   * unsent in the chat it showed until now. With `carry`, the page keeps what its
   * composer holds for this chat, instead of `draft`.
   */
  | {
      readonly type: 'show';
      readonly seq: number;
      readonly key: number;
      readonly entries: readonly ChatEntry[];
      readonly draft: string;
      /** The images that stand unsent in the composer beside that text. */
      readonly draftImages?: readonly ImageRef[];
      readonly carry: boolean;
      /** Left out for a chat without a reply. */
      readonly context?: ContextState;
      /** Why the chat is not saved, in words, when it is not. */
      readonly notSaved?: string;
      /** The project rules the model follows in the chat, when there are any. */
      readonly rules?: RulesLine;
      /** The reply of this chat that is being written. The page goes on showing it. */
      readonly running?: RunningNote;
      /** The messages that wait, once any was sent while a reply was written. */
      readonly waiting?: WaitingNote;
      /**
       * The number of the reply of the chat the page leaves that goes on
       * being written. A message the page still waits for with another
       * number was refused.
       */
      readonly leftRunning?: number;
    }
  /** What a finished reply of chat `chat` changed, now with its files. It takes the place of the note with its key. */
  | { readonly type: 'changes'; readonly chat: number; readonly changes: ChangesNote }
  /** The answer to the page asking for the changed lines of a file, by the key of the note and the file's place in it. */
  | {
      readonly type: 'changeLines';
      readonly chat: number;
      readonly key: number;
      readonly file: number;
      readonly lines: ChangedLines;
    }
  /** An image the page asked for, as base64. Without `data` it is not there any more. */
  | { readonly type: 'image'; readonly image: string; readonly data?: string }
  /** What chat `key` is doing now: nothing, when `state` is left out. */
  | { readonly type: 'chatState'; readonly key: number; readonly state?: ChatActivity }
  /** Show the chat list in the panel, in place of the chat. */
  | {
      readonly type: 'history';
      readonly items: readonly ChatListItem[];
      readonly more?: OlderChats;
    }
  /** The next chats of the list that is shown. They go after those it has. */
  | {
      readonly type: 'olderChats';
      readonly items: readonly ChatListItem[];
      readonly more?: OlderChats;
    }
  /**
   * The message the page sent as the answer to a command of request `id`
   * was no answer: nothing waited for one any more. It goes back into the
   * composer.
   */
  | ({ readonly type: 'unanswered'; readonly id: number } & Said)
  /** Move the cursor to the composer. */
  | { readonly type: 'focus' }
  /** The page is a chat tab: it shows its own buttons for a new chat and the chat list. */
  | { readonly type: 'inTab' }
  /** Whether the text of copy request `id` reached the clipboard. */
  | { readonly type: 'copied'; readonly id: number; readonly ok: boolean }
  /** How the saving of a picture ended that the page asked for as `id`. */
  | { readonly type: 'pictureSaved'; readonly id: number; readonly end: SaveEnd }
  | PictureAsked;
