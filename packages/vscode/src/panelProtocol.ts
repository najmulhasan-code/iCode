import type {
  ChatTurnLinesResult,
  Drawing,
  EffortLevel,
  FileChange,
  LineCount,
  ProposedChange,
  StopReason,
  ToolState,
} from '@icode/protocol';
import type { SaveEnd } from './drawing/pictureFile';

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

/** A reply that is being written, as far as it has come, for a page that shows its chat. */
export interface RunningNote {
  /** The number of the request, which the pieces still to come carry. */
  readonly id: number;
  /** The message it answers. */
  readonly text: string;
  /** What was written and done so far, in order. */
  readonly parts: readonly ReplyPart[];
  readonly thinking: readonly RunningThinking[];
  /** How long it has run. */
  readonly elapsedMs: number;
}

/**
 * One stretch of thinking in a reply: the readable summary the provider gave,
 * which can be empty, and how long the thinking took, measured by the
 * extension from the provider's start signal to its end.
 */
export interface ThinkingNote {
  readonly summary: string;
  readonly elapsedMs: number;
  /** How many tool requests the reply had asked for when this thinking began. */
  readonly afterCall?: number;
}

/** How much a model can be asked to think, the least first. Each model has some of these or none. */
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[];
export type Level = EffortLevel;

export function isLevel(value: unknown): value is Level {
  return (LEVELS as readonly unknown[]).includes(value);
}

/** Whether a value is the levels of a model. */
export function isLevels(value: unknown): value is readonly Level[] {
  return Array.isArray(value) && value.length <= LEVELS.length && value.every(isLevel);
}

/** How the person wants changes to their files made: at once, or each one shown first. */
export const CHANGE_MODES = ['auto', 'ask'] as const;
export type ChangeMode = (typeof CHANGE_MODES)[number];

/**
 * A change to a file that a tool request would make, as a chat shows it.
 * While `waiting`, the person is asked about it, and answers with a message
 * they write, as for a command.
 */
export interface ChangeNote {
  readonly change: ProposedChange;
  readonly waiting: boolean;
  /** The message the person wrote as their answer, once they answered. */
  readonly said?: string;
  /** What they wrote is being read. The change is not made while it is. */
  readonly reading?: true;
}

/** What can be said about a command: to run it once, to run it and allow it for good, or not to run it. */
export type CommandAnswer = 'accept' | 'always' | 'refuse';

/**
 * A command a tool request would run, as a chat shows it. While `waiting`,
 * the person is asked about it, in words, and answers with a message they
 * write. `always` says that it can be allowed for good for this project; a
 * command that cannot be read with certainty, or that changes how its own
 * parts run, is asked about each time.
 */
export interface CommandNote {
  readonly command: string;
  /** What the model asks the person with, in its own words. They are drawn as plain text. */
  readonly question?: string;
  readonly waiting: boolean;
  readonly always: boolean;
  /** The message the person wrote as their answer, once they answered. */
  readonly said?: string;
  /** What they wrote is being read. The command does not run while it is. */
  readonly reading?: true;
  /** The command keeps running after the reply, until it is stopped or its chat is closed. */
  readonly background?: true;
  /**
   * What an answer of "always" allows from then on: each plain command of
   * the line that does more than look, as its words with a space between.
   * Each is allowed by itself, also outside this line, and is drawn on a
   * line of its own.
   */
  readonly parts?: readonly string[];
}

/**
 * One request of the model for a tool, as a chat shows it. `call` tells the
 * requests of one reply apart. `target` and `summary` are short words of the
 * engine: what the tool works on, and how it went. A request without a
 * state has not ended, or its end was never told.
 */
export interface ToolNote {
  readonly call: number;
  readonly name: string;
  readonly target?: string;
  readonly state?: ToolState;
  readonly summary?: string;
  /**
   * What the request got: what a command wrote, the lines of a file that
   * were read, or what a search found. Before the request ended: the end of
   * what a command wrote so far.
   */
  readonly output?: string;
  /**
   * How many lines of a file's content the model has written so far. Only
   * while the model still writes the request: it goes once the request is
   * looked at or run.
   */
  readonly lines?: number;
  /**
   * Set while nothing but the writing of the request was told: `writing`
   * while the model still writes it, `written` once the model wrote it whole
   * and it waits for its turn to run. It goes once the request is looked at
   * or run, or has ended.
   */
  readonly draft?: 'writing' | 'written';
  /**
   * The last lines of a file's content that the model wrote, with the number
   * of the first of them in that content. They stay until the change the
   * request makes is known, or the request has ended.
   */
  readonly tail?: { readonly from: number; readonly text: string };
  /** The change the request would make to a file, when it is one that changes a file. */
  readonly change?: ChangeNote;
  /** The command the request would run, when the person was asked about it. */
  readonly command?: CommandNote;
}

/** One step of a tool during a reply, as the engine tells it. */
export type ToolStep =
  /** The change the request would make, and whether the person is asked about it now. */
  | ({
      readonly call: number;
      readonly step: 'change';
      readonly name: string;
    } & ChangeNote)
  /** The command the request would run, and whether the person is asked about it now. */
  | ({
      readonly call: number;
      readonly step: 'command';
      readonly name: string;
    } & CommandNote)
  | {
      readonly call: number;
      readonly step: 'start';
      readonly name: string;
      readonly target?: string;
    }
  /**
   * The model writes the request: that it began it, then what it will work
   * on, how many lines of a file's content are written so far, and the
   * last few of them. With
   * `written`, the model wrote it whole, and it waits for its turn to run.
   */
  | {
      readonly call: number;
      readonly step: 'writing';
      readonly name: string;
      readonly target?: string;
      readonly lines?: number;
      readonly tail?: string;
      readonly written?: true;
    }
  /**
   * The engine reads whether the person asked for what the request would do.
   * Nothing is done until it is told as started once more, and the person
   * may be asked first.
   */
  | {
      readonly call: number;
      readonly step: 'soon';
      readonly name: string;
    }
  /** The end of what a running command wrote so far, in place of what came before. */
  | {
      readonly call: number;
      readonly step: 'output';
      readonly name: string;
      readonly output: string;
    }
  | {
      readonly call: number;
      readonly step: 'end';
      readonly name: string;
      readonly state: ToolState;
      readonly summary?: string;
      readonly output?: string;
    };

/** What a reply changed in the person's files, as a chat says it in one line under the reply. */
export interface ChangesNote {
  /** How many files the reply changed, as the engine counted them: also those a command changed. */
  readonly files: number;
  /** The names of the first of them. */
  readonly named: readonly string[];
  /** The number the page asks about the changes by. Left out when nothing can be asked. */
  readonly key?: number;
  /**
   * The files, once the engine has said what became of each: that takes a
   * moment after the reply has ended. The page names a file by its place here.
   */
  readonly list?: readonly ChangedFile[];
  /** How many files the list does not name, when it does not name them all. */
  readonly more?: number;
}

/** One file a reply changed. */
export interface ChangedFile {
  /** From its folder, with `/` between the names. */
  readonly path: string;
  /** The name of its folder, when the files are of more than one. */
  readonly folder?: string;
  readonly change: FileChange;
  /** How many lines the reply put in and took out. Left out when that is not known, such as for a picture. */
  readonly lines?: LineCount;
}

/** The lines a reply changed in one file, or why they are not given, in words. */
export type ChangedLines = ChatTurnLinesResult | { readonly why: string };

const isAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isLineCount = (value: unknown): value is LineCount => {
  const { added, removed } = (value ?? {}) as Record<string, unknown>;
  return isAmount(added) && isAmount(removed);
};

function isChangedFile(value: unknown): value is ChangedFile {
  const { path, folder, change, lines } = (value ?? {}) as Record<string, unknown>;
  return (
    typeof path === 'string' &&
    (folder === undefined || typeof folder === 'string') &&
    (change === 'new' || change === 'edited' || change === 'deleted') &&
    (lines === undefined || isLineCount(lines))
  );
}

/** Whether a value from the extension is the changed lines of a file, or why there are none. */
export function isChangedLines(value: unknown): value is ChangedLines {
  const { why, parts } = (value ?? {}) as Record<string, unknown>;
  return typeof why === 'string' || (isLineCount(value) && Array.isArray(parts));
}

/** Whether a value from the extension is a note of what a reply changed. */
export function isChangesNote(value: unknown): value is ChangesNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { files, named, key, list, more } = value as Record<string, unknown>;
  return (
    typeof files === 'number' &&
    Array.isArray(named) &&
    named.every((name) => typeof name === 'string') &&
    (key === undefined || isAmount(key)) &&
    (list === undefined || (Array.isArray(list) && list.every(isChangedFile))) &&
    (more === undefined || isAmount(more))
  );
}

/**
 * Whether iCode can reach a model: the name of the saved key in use in this
 * window, whether there is one, and the model. The key itself is never told
 * to a page.
 */
export interface ModelAccess {
  readonly provider: string;
  readonly hasKey: boolean;
  /** The model in use as the person reads it, or words for none being chosen. */
  readonly model?: string;
  /** Set when a model must be chosen before a message can be sent. */
  readonly modelNeeded?: true;
  /** The id of the model in use, as its provider names it. */
  readonly id?: string;
  /** The level the person chose for the model. Left out, its own default holds. */
  readonly level?: Level;
  /** The levels the model has, once they are known. */
  readonly levels?: readonly Level[];
}

/** The company a key is of, as far as the way it begins says. */
export type KeyOwner = 'anthropic' | 'openai';

/**
 * Whose key this is, from the way it begins, or nothing when that does not
 * say. Only beginnings that one company alone uses count: a plain `sk-` is
 * used by several, and a guess would send a key to the wrong one.
 */
export function keyOwner(key: string): KeyOwner | undefined {
  const text = key.trim();
  if (text.startsWith('sk-ant-')) {
    return 'anthropic';
  }
  // Keys that can ask a model. A key for managing an account is not one.
  if (['sk-proj-', 'sk-svcacct-'].some((start) => text.startsWith(start))) {
    return 'openai';
  }
  return undefined;
}

/** The kinds of provider a key can be for. */
export const KEY_PROVIDERS = ['anthropic', 'openai-compatible'] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

/** A saved key as the page lists it: its name and where it goes. Never a part of the key. */
export interface KeyLine {
  readonly id: string;
  /** The name the person reads, and can change. */
  readonly label: string;
  /** The host the key is sent to. */
  readonly place: string;
  /** Set on the key in use in this window. */
  readonly inUse?: true;
  /** Set when the models of this key are left out of the list of models. */
  readonly hidden?: true;
  /** The variable of the environment the key is read from, for a key that is not saved itself. */
  readonly from?: string;
  /** Why a key read from a variable cannot be used now. */
  readonly waiting?: string;
  /** Set for a server on this computer that needs no key. */
  readonly keyless?: true;
}

/** A model server found on this computer, by its port, or one that asks for a key. */
export interface LocalLine {
  readonly port: number;
  readonly label: string;
  readonly place: string;
  readonly needsKey?: true;
}

/**
 * A key found in the environment of the editor, by the name of its
 * variable, with the name it would get and its host, or why it cannot be used.
 */
export interface FoundLine {
  readonly variable: string;
  readonly label?: string;
  readonly place?: string;
  /** The variable that set the address in place of the provider's own. */
  readonly base?: string;
  readonly problem?: string;
}

/** A key that an earlier version saved, which has no address of its own yet. */
export interface OldKeyLine {
  readonly provider: KeyProvider;
  /** The host the settings of that version name for it, for the person to confirm. */
  readonly suggested?: string;
  /** The host of the company itself. */
  readonly own: string;
}

/** The saved keys, as the page lists them above the message box. */
export interface KeysNote {
  readonly items: readonly KeyLine[];
  readonly old: readonly OldKeyLine[];
  /** Keys found in the environment that are not in use yet. */
  readonly found?: readonly FoundLine[];
  /** Set when the window is remote: variables are then read on the other machine. */
  readonly remote?: true;
  /** Model servers found on this computer that are not saved yet. */
  readonly local?: readonly LocalLine[];
}

/** Where the person says a key of an earlier version belongs. */
export const OLD_KEY_PLACES = ['suggested', 'own', 'other'] as const;
export type OldKeyPlace = (typeof OLD_KEY_PLACES)[number];

const MOST_KEYS = 200;
const LONGEST_KEY_TEXT = 300;

/** Whether a value from the extension is a list of saved keys for the page. */
export function isKeysNote(value: unknown): value is KeysNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { items, old, found, remote, local } = value as Record<string, unknown>;
  const text = (one: unknown): boolean =>
    typeof one === 'string' && one !== '' && one.length <= LONGEST_KEY_TEXT;
  const provider = (one: unknown): boolean => KEY_PROVIDERS.some((known) => known === one);
  return (
    Array.isArray(items) &&
    items.length <= MOST_KEYS &&
    items.every((one: unknown) => {
      if (typeof one !== 'object' || one === null) {
        return false;
      }
      const line = one as Record<string, unknown>;
      return (
        text(line.id) &&
        text(line.label) &&
        text(line.place) &&
        (line.inUse === undefined || line.inUse === true) &&
        (line.hidden === undefined || line.hidden === true) &&
        (line.from === undefined || text(line.from)) &&
        (line.waiting === undefined || text(line.waiting)) &&
        (line.keyless === undefined || line.keyless === true)
      );
    }) &&
    Array.isArray(old) &&
    old.length <= KEY_PROVIDERS.length &&
    old.every((one: unknown) => {
      if (typeof one !== 'object' || one === null) {
        return false;
      }
      const line = one as Record<string, unknown>;
      return (
        provider(line.provider) &&
        text(line.own) &&
        (line.suggested === undefined || text(line.suggested))
      );
    }) &&
    (found === undefined ||
      (Array.isArray(found) &&
        found.length <= MOST_KEYS &&
        found.every((one: unknown) => {
          if (typeof one !== 'object' || one === null) {
            return false;
          }
          const line = one as Record<string, unknown>;
          // A key that can be used, or a reason that it cannot.
          return (
            text(line.variable) &&
            (line.problem === undefined
              ? text(line.label) && text(line.place) && (line.base === undefined || text(line.base))
              : text(line.problem) &&
                line.label === undefined &&
                line.place === undefined &&
                line.base === undefined)
          );
        }))) &&
    (remote === undefined || remote === true) &&
    (local === undefined ||
      (Array.isArray(local) &&
        local.length <= MOST_KEYS &&
        local.every((one: unknown) => {
          if (typeof one !== 'object' || one === null) {
            return false;
          }
          const line = one as Record<string, unknown>;
          return (
            Number.isInteger(line.port) &&
            (line.port as number) > 0 &&
            (line.port as number) < 65536 &&
            text(line.label) &&
            text(line.place) &&
            (line.needsKey === undefined || line.needsKey === true)
          );
        })))
  );
}

/** One model of a provider's list, as the page shows it. */
export interface ModelLine {
  readonly id: string;
  /** The name the provider gives the model for people. */
  readonly name?: string;
  /** Set on the model iCode uses now. */
  readonly inUse?: true;
  /** Set on a model that stands apart from the ones usually chosen. */
  readonly shelf?: 'older' | 'other';
  /** The day the provider takes the model away, when it says. */
  readonly retires?: string;
  /** The saved key the model is of, when the list holds the models of several. */
  readonly key?: string;
  /** The levels the model has, when it has any. */
  readonly levels?: readonly Level[];
  /** The level the person chose for the model. */
  readonly level?: Level;
}

/** What a page says with the model the person picked. */
export interface PickedModel {
  /** The saved key a listed model is of. Left out, it is the key in use. */
  readonly key?: string;
  /** The level picked with it. Left out, the one kept for the model holds. */
  readonly level?: Level | 'default';
  /** Set when the list stays open. */
  readonly stay?: true;
}

/** One saved key whose models are in a list, by the name the person gave it. */
export interface ModelGroup {
  readonly id: string;
  readonly label: string;
  /** Set on the key in use in this window. A typed name goes to it. */
  readonly inUse?: true;
  /** Why its models could not be listed, when they could not. */
  readonly words?: string;
}

/**
 * The list of models above the message box: being asked for, there, or
 * the reason it did not come, in words for the person. A name can be typed
 * in every state.
 */
export type ModelsNote =
  | { readonly state: 'loading' }
  | {
      readonly state: 'ready';
      readonly items: readonly ModelLine[];
      /** Set when the provider has more models than are listed. */
      readonly more?: true;
      /** The saved keys the models are of, in order, when there are several. */
      readonly groups?: readonly ModelGroup[];
      /** Set while the models of some of these keys are still asked for. */
      readonly asking?: true;
    }
  | { readonly state: 'failed'; readonly words: string };

/** The most models of one list. The models of several saved keys are listed together. */
export const MOST_MODELS = 4000;
const LONGEST_MODEL_TEXT = 200;
const MOST_GROUPS = 200;

/** Whether a value from the extension is a list of models for the page. */
export function isModelsNote(value: unknown): value is ModelsNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const note = value as Record<string, unknown>;
  if (note.state === 'loading') {
    return true;
  }
  if (note.state === 'failed') {
    return typeof note.words === 'string';
  }
  // No more, and no longer, than the core lists.
  const text = (one: unknown): boolean =>
    typeof one === 'string' && one !== '' && one.length <= LONGEST_MODEL_TEXT;
  return (
    note.state === 'ready' &&
    Array.isArray(note.items) &&
    note.items.length <= MOST_MODELS &&
    [undefined, true].includes(note.asking as undefined) &&
    note.items.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        text((item as { id?: unknown }).id) &&
        ((item as { name?: unknown }).name === undefined ||
          text((item as { name?: unknown }).name)) &&
        [undefined, 'older', 'other'].includes((item as { shelf?: unknown }).shelf as undefined) &&
        ((item as { retires?: unknown }).retires === undefined ||
          (typeof (item as { retires?: unknown }).retires === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test((item as { retires: string }).retires))) &&
        ((item as { key?: unknown }).key === undefined || text((item as { key?: unknown }).key)) &&
        ((item as { levels?: unknown }).levels === undefined ||
          isLevels((item as { levels?: unknown }).levels)) &&
        ((item as { level?: unknown }).level === undefined ||
          isLevel((item as { level?: unknown }).level)),
    ) &&
    (note.groups === undefined ||
      (Array.isArray(note.groups) &&
        note.groups.length <= MOST_GROUPS &&
        note.groups.every(
          (group: unknown) =>
            typeof group === 'object' &&
            group !== null &&
            text((group as { id?: unknown }).id) &&
            typeof (group as { label?: unknown }).label === 'string' &&
            (group as { label: string }).label.length <= LONGEST_KEY_TEXT &&
            [undefined, true].includes((group as { inUse?: unknown }).inUse as undefined) &&
            ((group as { words?: unknown }).words === undefined ||
              (typeof (group as { words?: unknown }).words === 'string' &&
                (group as { words: string }).words.length <= LONGEST_KEY_TEXT)),
        )))
  );
}

/**
 * A message the person sent while the reply was written, where the model
 * read it. One the model keeps for later is `next`, and is shown with what
 * waits, not here. It is `dropped` once the model says that it is not
 * needed any more, and `taken` once it went back to the person. In a chat
 * that was opened again it is `left` when it was kept and never began.
 */
export interface SentPart {
  readonly kind: 'sent';
  /** The number it is known by in its chat. */
  readonly key: number;
  readonly text: string;
  readonly state?: 'next' | 'dropped' | 'taken' | 'left';
  /** The person asked for it back when the model had read it already. */
  readonly late?: true;
}

/**
 * A piece of a reply in which tools were used: text of the model, one tool
 * request, or a message the person sent meanwhile.
 */
export type ReplyPart =
  | { readonly kind: 'text'; readonly text: string }
  | ({ readonly kind: 'tool' } & ToolNote)
  | SentPart;

/** A message the person sent while a reply is written, for as long as it waits. */
export interface SentNote {
  readonly key: number;
  readonly text: string;
  /** The model has not read it yet, or keeps it as a job of its own for after this reply. */
  readonly state: 'unread' | 'next';
  /** The person asked for it back when the model had read it already. */
  readonly late?: true;
}

/** The messages of a chat that wait, in the order they are shown. */
export interface WaitingNote {
  readonly items: readonly SentNote[];
  /** The highest number of a message of this chat that has arrived: one up to it that is not here waits no longer. */
  readonly taken: number;
}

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
 * The most characters of one message. As text on the line to the engine it
 * can grow to six times that, which still fits into one line there.
 */
export const MAX_MESSAGE_CHARS = 2_000_000;

/** The most messages that wait in one chat. */
export const MAX_WAITING = 20;

/**
 * Why a message cannot be sent, in words, when it cannot: it is too long, or
 * too much waits already. What waits can become one message, so all of it
 * together is no longer than one may be.
 */
export function whyNotSent(
  text: string,
  waiting: readonly { readonly text: string }[],
): string | undefined {
  if (text.length > MAX_MESSAGE_CHARS) {
    return 'This message is too long to send. Make it shorter.';
  }
  if (waiting.length >= MAX_WAITING) {
    return `${String(MAX_WAITING)} messages are already waiting. Send this one after iCode has read some of them.`;
  }
  const together = wordsOf([...waiting, { text }]).length;
  return waiting.length > 0 && together > MAX_MESSAGE_CHARS
    ? 'The messages that wait are too long together with this one. Send it when they are read.'
    : undefined;
}

/** The words of several messages as one text. */
export function wordsOf(items: readonly { readonly text: string }[]): string {
  return items.map(({ text }) => text).join('\n\n');
}

/** The text of a message that goes back to the person, by the number of that message. */
export interface ReturnedText {
  readonly key: number;
  readonly text: string;
}

/** Whether a value from the extension is a list of the messages that wait. */
export function isWaitingNote(value: unknown): value is WaitingNote {
  const { items, taken } = (value ?? {}) as Record<string, unknown>;
  return (
    isAmount(taken) &&
    Array.isArray(items) &&
    items.every((item: unknown) => {
      const { key, text, state, late } = (item ?? {}) as Record<string, unknown>;
      return (
        isAmount(key) &&
        typeof text === 'string' &&
        (state === 'unread' || state === 'next') &&
        (late === undefined || late === true)
      );
    })
  );
}

/** Whether a value from the extension is a message the model read. */
export function isSentPart(value: unknown): value is SentPart {
  const { kind, key, text, state, late } = (value ?? {}) as Record<string, unknown>;
  return (
    kind === 'sent' &&
    isAmount(key) &&
    typeof text === 'string' &&
    [undefined, 'next', 'dropped', 'taken', 'left'].includes(state as undefined) &&
    (late === undefined || late === true)
  );
}

/** The parts of a reply with a message the model read, in place of what was known of it, or last. */
export function withSent(parts: readonly ReplyPart[], sent: SentPart): readonly ReplyPart[] {
  return parts.some((part) => part.kind === 'sent' && part.key === sent.key)
    ? parts.map((part) => (part.kind === 'sent' && part.key === sent.key ? sent : part))
    : [...parts, sent];
}

/**
 * The parts of a reply with a piece of text added. Text that follows a tool
 * request begins a part of its own, so the parts stay in the order things
 * happened.
 */
export function withText(parts: readonly ReplyPart[], piece: string): readonly ReplyPart[] {
  const last = parts.at(-1);
  if (last?.kind === 'text') {
    return [...parts.slice(0, -1), { kind: 'text', text: last.text + piece }];
  }
  return [...parts, { kind: 'text', text: piece }];
}

/**
 * The parts of a reply with a step of a tool taken in. A request starts at
 * most once and ends once: a second start, and an end after the end, change
 * nothing. Only a request whose answer was being read is told as started once
 * more, when it does start. A request that is never run is told by its end alone, or after
 * the steps of its writing.
 */
export function withTool(parts: readonly ReplyPart[], step: ToolStep): readonly ReplyPart[] {
  const known = parts.find((part) => part.kind === 'tool' && part.call === step.call);
  if (step.step === 'writing') {
    const told = {
      ...(step.target === undefined ? {} : { target: step.target }),
      ...(step.lines === undefined ? {} : { lines: step.lines }),
      ...(step.tail === undefined || step.lines === undefined
        ? {}
        : {
            tail: {
              from: Math.max(1, step.lines - step.tail.split('\n').length + 1),
              text: step.tail,
            },
          }),
      draft: step.written === true ? ('written' as const) : ('writing' as const),
    };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, ...told }];
    }
    // Only a request that nothing else was told of yet is still being
    // written, and one that was written whole stays so.
    if (known.kind !== 'tool' || known.draft !== 'writing') {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, ...told } : part));
  }
  if (step.step === 'soon') {
    // Like a request that was written whole and has not begun.
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, draft: 'written' }];
    }
    return known.kind !== 'tool' || known.state !== undefined
      ? parts
      : parts.map((part) => (part === known ? { ...known, draft: 'written' } : part));
  }
  // Any other step tells that the request is looked at or run: it is no
  // draft any longer, and its count of lines goes.
  if (known?.kind === 'tool' && (known.lines !== undefined || known.draft !== undefined)) {
    const written: ReplyPart = { ...known };
    delete (written as { lines?: number }).lines;
    delete (written as { draft?: string }).draft;
    if (step.step === 'start' && step.target !== undefined) {
      // What was told while it was written can be a part of what it works on.
      delete (written as { target?: string }).target;
    }
    return withTool(
      parts.map((part) => (part === known ? written : part)),
      step,
    );
  }
  // The change itself, or the end, takes the place of the lines being written.
  if (
    known?.kind === 'tool' &&
    known.tail !== undefined &&
    (step.step === 'change' || step.step === 'end')
  ) {
    const told: ReplyPart = { ...known };
    delete (told as { tail?: unknown }).tail;
    return withTool(
      parts.map((part) => (part === known ? told : part)),
      step,
    );
  }
  if (step.step === 'change') {
    const said = step.said ?? (known?.kind === 'tool' ? known.change?.said : undefined);
    const change: ChangeNote = {
      change: step.change,
      waiting: step.waiting,
      ...(said === undefined ? {} : { said }),
      ...(step.reading === true ? { reading: true } : {}),
    };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, change }];
    }
    // A request that has ended is asked about no longer, whatever comes late.
    if (known.kind !== 'tool' || (known.state !== undefined && step.waiting)) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, change } : part));
  }
  if (step.step === 'command') {
    const said = step.said ?? (known?.kind === 'tool' ? known.command?.said : undefined);
    const command: CommandNote = {
      command: step.command,
      waiting: step.waiting,
      always: step.always,
      ...(step.question === undefined ? {} : { question: step.question }),
      ...(step.reading === true ? { reading: true } : {}),
      ...(step.background === true ? { background: true } : {}),
      ...(step.parts === undefined ? {} : { parts: step.parts }),
      // What the person answered stays with the command, whatever is told of it later.
      ...(said === undefined ? {} : { said }),
    };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, command }];
    }
    if (known.kind !== 'tool' || (known.state !== undefined && step.waiting)) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, command } : part));
  }
  if (step.step === 'output') {
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, output: step.output }];
    }
    // What a running command wrote is told no more once its request has ended.
    if (known.kind !== 'tool' || known.state !== undefined) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, output: step.output } : part));
  }
  // Whatever is told next of a request, the person's answer to it was read.
  if (known?.kind === 'tool' && (known.command?.reading ?? known.change?.reading) === true) {
    const read = <T extends { readonly reading?: true }>(note: T): T => {
      const without = { ...note };
      delete (without as { reading?: true }).reading;
      return without;
    };
    const { command, change } = known;
    const settled = {
      ...known,
      ...(command === undefined ? {} : { command: read(command) }),
      ...(change === undefined ? {} : { change: read(change) }),
    };
    return withTool(
      parts.map((part) => (part === known ? settled : part)),
      step,
    );
  }
  if (step.step === 'start') {
    const target = step.target === undefined ? {} : { target: step.target };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, ...target }];
    }
    // A request known only by its change so far learns what it works on.
    if (known.kind !== 'tool' || known.state !== undefined || known.target !== undefined) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, ...target } : part));
  }
  const ended = {
    state: step.state,
    ...(step.summary === undefined ? {} : { summary: step.summary }),
    ...(step.output === undefined ? {} : { output: step.output }),
  };
  if (known === undefined) {
    return [...parts, { kind: 'tool', call: step.call, name: step.name, ...ended }];
  }
  if (known.kind !== 'tool' || known.state !== undefined) {
    return parts;
  }
  // With its end, a request is asked about no longer.
  const settled = {
    ...(known.change === undefined ? {} : { change: { ...known.change, waiting: false } }),
    ...(known.command === undefined ? {} : { command: { ...known.command, waiting: false } }),
  };
  // What the command wrote so far goes: the end tells all it wrote, or nothing.
  const before: ReplyPart = { ...known };
  delete (before as { output?: string }).output;
  return parts.map((part) => (part === known ? { ...before, ...settled, ...ended } : part));
}

/** The text of a reply: its pieces of text, each set apart from the next. */
export function textOf(parts: readonly ReplyPart[]): string {
  return parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])).join('\n\n');
}

/**
 * The parts of a reply that has ended, without the requests that were only
 * ever written: the model did not write them whole, or the reply ended
 * before they were looked at. Nothing of them is kept with the chat, so a
 * chat that is opened again shows the same. Text on both sides of such a
 * request is one piece again.
 */
export function withoutDrafts(parts: readonly ReplyPart[]): readonly ReplyPart[] {
  if (!parts.some((part) => part.kind === 'tool' && part.draft !== undefined)) {
    return parts;
  }
  let kept: readonly ReplyPart[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      kept = withText(kept, part.text);
    } else if (part.kind === 'sent' || part.draft === undefined) {
      kept = [...kept, part];
    }
  }
  return kept;
}

/** Whether a reply is more than its text: a tool was asked for, or the person sent something meanwhile. */
export function usedTools(parts: readonly ReplyPart[]): boolean {
  return parts.some((part) => part.kind !== 'text');
}

/**
 * One thing a chat shows, in order. A reply without a stop reason is the part
 * of a reply that was written before the request failed. `elapsedMs` is how
 * long the request took, from the moment the extension accepted the message
 * to its end, on a clock that cannot jump.
 */
export type ChatEntry =
  /** `at`: when it was sent, in milliseconds since 1970 in UTC, when that is known. */
  | { readonly kind: 'user'; readonly text: string; readonly at?: number }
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

/**
 * A message from the extension to the page. Every reply message names the
 * request it belongs to.
 */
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
   * With `withdraw`, the message was not sent: it was refused, or the chat
   * can no longer be continued. Its text goes back into the composer.
   */
  | {
      readonly type: 'error';
      readonly id: number;
      readonly message: string;
      readonly withdraw?: true;
      /** How long the request took. Left out for a message that was never sent. */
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
  | {
      readonly type: 'began';
      readonly chat: number;
      readonly id: number;
      readonly text: string;
      readonly at: number;
      readonly waiting: WaitingNote;
    }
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
   * Show this chat. The page answers with `switched`, naming `seq` and the
   * unsent text of the chat it showed until now. With `carry`, the page keeps
   * the text in its composer for this chat, instead of `draft`.
   */
  | {
      readonly type: 'show';
      readonly seq: number;
      readonly key: number;
      readonly entries: readonly ChatEntry[];
      readonly draft: string;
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
  /** What chat `key` is doing now: nothing, when `state` is left out. */
  | { readonly type: 'chatState'; readonly key: number; readonly state?: ChatActivity }
  /** Show the chat list in the panel, in place of the chat. */
  | { readonly type: 'history'; readonly items: readonly ChatListItem[] }
  /**
   * The message the page sent as the answer to a command of request `id`
   * was no answer: nothing waited for one any more. Its text goes back
   * into the composer.
   */
  | { readonly type: 'unanswered'; readonly id: number; readonly text: string }
  /** Move the cursor to the composer. */
  | { readonly type: 'focus' }
  /** The page is a chat tab: it shows its own buttons for a new chat and the chat list. */
  | { readonly type: 'inTab' }
  /** Whether the text of copy request `id` reached the clipboard. */
  | { readonly type: 'copied'; readonly id: number; readonly ok: boolean }
  /** How the saving of a picture ended that the page asked for as `id`. */
  | { readonly type: 'pictureSaved'; readonly id: number; readonly end: SaveEnd }
  | PictureAsked;
