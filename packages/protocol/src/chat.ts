import type { RequestId } from './messages.js';
import { type EffortLevel, isEffortLevel } from './modelConfig.js';
import { MAX_UNDONE_FILES, type TurnFile, isTurnFile, isTurnFiles } from './turnFiles.js';
import { isCount, isRecord } from './valueChecks.js';

/** Request: start a new, empty conversation. The core answers with its id. */
export const CONVERSATION_CREATE_METHOD = 'conversation/create';

/**
 * Request: add one user message to a conversation, send the conversation to
 * the model and stream the reply.
 */
export const CHAT_SEND_METHOD = 'chat/send';

/**
 * Request: one more message into a conversation whose reply is still being
 * written. The model reads it between two steps, after the tools that run
 * have ended. The core answers with the number of the message. When no
 * reply is being written it fails with `NotWorking`, and the message is to
 * be sent with `chat/send`.
 */
export const CHAT_ADD_METHOD = 'chat/add';

/**
 * Request: take back a message that was not read yet, or that is kept as
 * next. The answer says whether it was still there to take. A client that
 * starts a message kept as next takes it back first.
 */
export const CHAT_TAKE_METHOD = 'chat/take';

/**
 * Notification from the core: what became of a message sent with
 * `chat/add`. Told before the end of the turn. A message of which nothing
 * was told when the turn ends was not read: the client has its words, and
 * starts the next turn with them. When the turn did not come to its own end
 * (stop reason `end`), the core keeps nothing as next either: such a message
 * is the person's again.
 */
export const CHAT_ADDED_METHOD = 'chat/added';

/** Notification from the core: the next piece of the reply to a chat request. */
export const CHAT_DELTA_METHOD = 'chat/delta';

/**
 * Notification from the core: the model started or stopped thinking, or the
 * next piece of the readable summary of its thinking.
 */
export const CHAT_THINKING_METHOD = 'chat/thinking';

/** Notification from the core: a tool the model asked for started, or ended. */
export const CHAT_TOOL_METHOD = 'chat/tool';

/**
 * Notification from the core: the saved chat a turn is kept in, told once
 * its saving has begun, before the model is asked. A client knows the chat
 * by it while the reply is written. Not sent when the turn is not saved.
 */
export const CHAT_SAVED_METHOD = 'chat/saved';

export interface ChatSavedParams {
  readonly requestId: RequestId;
  /** The id of the saved chat, as `chats/list` gives it. */
  readonly chatId: string;
}

/** Whether a value can be the id of a saved chat: when it began, and four letters. */
export function isChatId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}-\d{4}-[a-z]{4}$/.test(value);
}

export function isChatSavedParams(value: unknown): value is ChatSavedParams {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { requestId, chatId } = value as { requestId?: unknown; chatId?: unknown };
  return (typeof requestId === 'string' || typeof requestId === 'number') && isChatId(chatId);
}

/**
 * Request from a client: what each file kept of one ended turn was before the
 * turn and is now, and how many of its lines the turn changed. Nothing is
 * changed.
 */
export const CHAT_TURN_REVIEW_METHOD = 'chat/turnReview';

/**
 * Request from a client: what one file kept of a turn held before the turn,
 * to be shown beside what it holds now.
 */
export const CHAT_TURN_FILE_METHOD = 'chat/turnFile';

/** Request from a client: the lines a turn changed in one of its files. */
export const CHAT_TURN_LINES_METHOD = 'chat/turnLines';

/**
 * Request from a client: let go of a conversation, its messages and what
 * its tools keep, when the client no longer needs it. A saved chat stays
 * saved and can be opened again. A conversation that is writing a reply,
 * or whose chat is being deleted, is refused as busy.
 * One that is not known is answered as closed.
 */
export const CHAT_CLOSE_METHOD = 'chat/close';

/** Notification from a client: stop the request with the given id. */
export const CANCEL_METHOD = '$/cancel';

export interface ConversationCreateResult {
  /** Names the conversation in later requests on this connection. */
  readonly conversationId: string;
}

export interface ChatSendParams {
  readonly conversationId: string;
  /** The message from the user. It must contain more than white space. */
  readonly text: string;
  /**
   * How long the person had already waited when this request was sent, in
   * milliseconds: the time the client spent getting ready, such as starting
   * the core. The core adds it to the time it measures, so that the time it
   * reports is the time the person waited. Left out, it counts as nothing.
   */
  readonly waitedMs?: number;
  /**
   * How much the person wants the model to think about this message. The
   * core sends it only to a model that has the level. Left out, or any other
   * value, the request is made as without a choice.
   */
  readonly effort?: EffortLevel;
}

export interface ChatAddParams {
  readonly conversationId: string;
  /** The message from the user. It must contain more than white space. */
  readonly text: string;
}

export interface ChatAddResult {
  /** The number of the message, counted from one in its conversation. */
  readonly message: number;
}

export interface ChatTakeParams {
  readonly conversationId: string;
  readonly message: number;
  /**
   * The message is taken to begin the next turn with it. Without this, the
   * person took it back: when it was kept as next, the model is told that it
   * does not start.
   */
  readonly starts?: true;
}

export interface ChatTakeResult {
  readonly taken: boolean;
}

/**
 * - `read`: it stands in the conversation. The model has begun to answer it,
 *   or, after a stop or a failure, is given it with the next message.
 * - `next`: the model keeps it as a job of its own, for after this turn.
 * - `dropped`: it is no longer kept as next.
 */
const ADDED_STATES = ['read', 'next', 'dropped'] as const;
export type AddedState = (typeof ADDED_STATES)[number];

export interface ChatAddedParams {
  readonly requestId: RequestId;
  readonly message: number;
  readonly state: AddedState;
}

function isMessageNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isChatAddParams(value: unknown): value is ChatAddParams {
  return isChatSendParams(value);
}

export function isChatAddResult(value: unknown): value is ChatAddResult {
  return isRecord(value) && isMessageNumber(value.message);
}

export function isChatTakeParams(value: unknown): value is ChatTakeParams {
  return (
    isRecord(value) &&
    typeof value.conversationId === 'string' &&
    isMessageNumber(value.message) &&
    (value.starts === undefined || value.starts === true)
  );
}

export function isChatTakeResult(value: unknown): value is ChatTakeResult {
  return isRecord(value) && typeof value.taken === 'boolean';
}

export function isChatAddedParams(value: unknown): value is ChatAddedParams {
  return (
    isRecord(value) &&
    (typeof value.requestId === 'string' || typeof value.requestId === 'number') &&
    isMessageNumber(value.message) &&
    ADDED_STATES.includes(value.state as AddedState)
  );
}

/**
 * One stretch of the model's thinking in a reply: the readable summary the
 * provider gave, which can be empty, and how long it took, measured by the
 * core from the provider's start signal to its end on a clock that only
 * moves forward.
 */
export interface ThinkingNote {
  readonly summary: string;
  readonly elapsedMs: number;
  /**
   * How many tool requests the turn had asked for when this thinking began,
   * so that a page can show it after the last of them. Left out where it is
   * not known.
   */
  readonly afterCall?: number;
}

/** Whether a value is one stretch of thinking of the shape above. */
export function isThinkingNote(value: unknown): value is ThinkingNote {
  return (
    isRecord(value) &&
    typeof value.summary === 'string' &&
    isDuration(value.elapsedMs) &&
    (value.afterCall === undefined || isCount(value.afterCall))
  );
}

/**
 * What the core measured about a request that reached a model, whatever its
 * outcome: how long it took, and the model's thinking in the order it
 * started, with every stretch ended. It comes with the answer, and in the
 * `data` of the error when the request failed.
 */
export interface RequestTiming {
  /** From the moment the core accepted the request to its end, plus `waitedMs`. */
  readonly elapsedMs: number;
  /** Left out when the model did not think. */
  readonly thinking?: readonly ThinkingNote[];
}

/**
 * Why a turn ended: the model finished, the model reached its output limit,
 * the provider's safety system declined the request, the request was
 * cancelled, or the core ended the turn at one of its own limits.
 */
export type StopReason = 'end' | 'max_tokens' | 'refusal' | 'cancelled' | 'limit';

/**
 * The limit of the core that ended a turn. `steps`: the model replied as
 * often as one turn may. `failed-steps`: no tool succeeded for several
 * steps in a row. `context`: the next request would have left no room for a
 * reply in what the model takes.
 */
export type TurnLimit = 'steps' | 'failed-steps' | 'context';

/**
 * Tokens one model request consumed, as the provider counted them. The core
 * never estimates these numbers. When the provider continued a declined
 * request on another model, they are the counts of the attempt that wrote the
 * reply, and leave out those of the declined one.
 */
export interface TokenUsage {
  /** All input the request carried, including what was read from or written to the cache. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The part of the input read from the provider's cache, when it says. */
  readonly cacheReadTokens?: number;
  /** The part of the input written to the provider's cache, when it says. */
  readonly cacheWriteTokens?: number;
}

/**
 * About how full a conversation is after a reply. It is the sum of what the
 * provider counted for the last request and its reply. The next request
 * starts from about there, but it is an estimate and no guarantee: a provider
 * may not send all of a reply's thinking back.
 */
export interface ContextSize {
  readonly usedTokens: number;
  /** The most input the model accepts in one request, when its provider says. */
  readonly limitTokens?: number;
}

/**
 * What a turn changed in the files of the workspace, as far as the core
 * keeps it and can take it back: told when the turn ends, however it ends.
 */
export interface ChangedByTurn {
  /** How many files. At least one. */
  readonly files: number;
  /** Some of them, to be named to the person: all when they are few. */
  readonly named?: readonly TurnFile[];
}

/** The most files that are named of what a turn changed. */
export const MAX_NAMED_FILES = 4;

/** What a core told of the changes of a turn, when it is whole. */
export function readChangedByTurn(value: unknown): ChangedByTurn | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { files, named } = value as { files?: unknown; named?: unknown };
  if (
    typeof files !== 'number' ||
    !Number.isSafeInteger(files) ||
    files < 1 ||
    files > MAX_UNDONE_FILES ||
    (named !== undefined &&
      (!isTurnFiles(named) || named.length > MAX_NAMED_FILES || named.length > files))
  ) {
    return undefined;
  }
  return {
    files,
    ...(named === undefined ? {} : { named: named.map(({ root, path }) => ({ root, path })) }),
  };
}

export interface ChatSendResult extends Partial<RequestTiming> {
  readonly stopReason: StopReason;
  /** Left out when the turn changed no file that can be taken back. */
  readonly changes?: ChangedByTurn;
  /** Which limit it was, when `stopReason` is `limit`. */
  readonly limit?: TurnLimit;
  /**
   * Left out when the counts are unknown; after a reply that was stopped,
   * declined or not kept, because what the conversation holds was then never
   * counted; and after a reply written by another model than the one asked
   * for, whose counts and limit differ.
   */
  readonly context?: ContextSize;
  /**
   * The counts of the last request to the model in this turn. A turn in
   * which tools ran made several requests, and these are of the last one
   * only. Left out when the provider reported no counts that can be
   * trusted, and when the turn was stopped.
   */
  readonly usage?: TokenUsage;
  /** The saved chat the conversation is kept in, once it has one. Its id in `chats/list`. */
  readonly chatId?: string;
  /** Why what was said is not saved, when it is not. Left out while the chat is saved. */
  readonly notSaved?: NotSavedReason;
  /** The project rules the model was given for this turn. Left out when there are none. */
  readonly rules?: RulesInUse;
}

/**
 * The project rules (AGENTS.md) the model follows in a conversation, so
 * the person can see which files they come from.
 */
export interface RulesInUse {
  /** The rule files the model was given, one for each folder, in order. */
  readonly files: readonly TurnFile[];
  /** Rule files that are there and could not be read: not text, or not a file. */
  readonly unread?: readonly TurnFile[];
  /**
   * The rule files of folders below the roots the model holds in the chat,
   * in the order it was given them. Left out when there are none.
   */
  readonly nested?: readonly TurnFile[];
  /** The rules were longer than the limit, and the end of the last file was left out. */
  readonly cut?: true;
  /** This turn told the model that the rules changed since it was last given them. */
  readonly changed?: true;
}

/**
 * Why a conversation is not saved:
 * - `not-configured`: the client gave no storage, as when the open folders are on another machine.
 * - `unavailable`: the saved chats could not be opened.
 * - `taken`: another window took the chat over while the reply was written.
 * - `damaged`: a line of the chat is not as it was written, so none is added.
 * - `newer`: a newer version of iCode added to the chat, so this one adds nothing.
 * - `setting`, `too-large`, `full`, `failed`: saving stopped in this chat, for this reason.
 */
export type NotSavedReason =
  | 'not-configured'
  | 'unavailable'
  | 'taken'
  | 'damaged'
  | 'newer'
  | 'setting'
  | 'too-large'
  | 'full'
  | 'failed';

export interface ChatDeltaParams {
  /** Id of the chat request this piece belongs to. */
  readonly requestId: RequestId;
  readonly text: string;
}

/**
 * One step of the model's thinking during a reply. A reply can have several
 * thinking blocks; `block` tells them apart. A block starts once, may get
 * summary text, and ends once. A reply that fails or is stopped can leave a
 * block without its end step. The answer to the request then holds every
 * block, ended, with its time.
 */
export type ChatThinkingParams =
  | { readonly requestId: RequestId; readonly block: number; readonly step: 'start' }
  | {
      readonly requestId: RequestId;
      readonly block: number;
      readonly step: 'text';
      /** Readable text written for a person. Never a provider's private data. */
      readonly text: string;
    }
  | {
      readonly requestId: RequestId;
      readonly block: number;
      readonly step: 'end';
      /** How long this stretch of thinking took, as the core measured it. */
      readonly elapsedMs: number;
    };

/**
 * How a tool request ended. `succeeded`: it ran and gave a result. `failed`:
 * it ran and could not do it. `refused`: it was never run, because the
 * request was wrong or could not be run then. `cancelled`: it was never
 * run, because the turn was stopped first. `interrupted`: it was stopped or
 * timed out while it ran, and what it did until then is not known.
 */
export type ToolState = 'succeeded' | 'failed' | 'refused' | 'cancelled' | 'interrupted';

export const TOOL_STATES: readonly ToolState[] = [
  'succeeded',
  'failed',
  'refused',
  'cancelled',
  'interrupted',
];

/** The most characters of the words about a tool step: its target, and how it went. */
export const MAX_TOOL_WORDS = 200;

/** The most characters of what a command wrote that a client is given with its end. */
export const MAX_TOOL_OUTPUT_CHARS = 32_000;

/** The most characters of the end of what a running command wrote so far. */
export const MAX_LIVE_OUTPUT_CHARS = 4_000;

/** The most characters of the last lines of a file that the model still writes. */
export const MAX_WRITING_TAIL_CHARS = 4_000;

/**
 * One step of a tool during a turn. `call` tells the requests of a turn
 * apart, counted from zero in the order they are first told. A request
 * starts at most once and ends once. One that is never run ends without a
 * start. A turn that is stopped can leave a request without its end.
 *
 * `target` and `summary` are short words for a person, on one line: what
 * the tool works on, such as a path, and how it went, such as the number of
 * lines read. What a tool returned to the model is never in them. A target
 * is a path or a pattern that the model wrote, cut short: a client draws it
 * as plain text, and does not take it as free of anything the model has
 * seen. `call` is the order in which requests are first told, which is not
 * always the order the model asked in.
 */
export type ChatToolParams =
  | {
      readonly requestId: RequestId;
      readonly call: number;
      readonly step: 'start';
      readonly name: string;
      readonly target?: string;
    }
  /**
   * A request while the model still writes it, before anything of it runs:
   * one step as soon as the model begins it, then one as its input grows,
   * each in place of the one before, a few times a second at most. They come
   * before the start of their request, and a request the model never
   * finishes writing is told by them alone.
   */
  | {
      readonly requestId: RequestId;
      readonly call: number;
      readonly step: 'writing';
      readonly name: string;
      /** What the request will work on, once the model has written that. */
      readonly target?: string;
      /** How many lines of a file's content the model has written so far. */
      readonly lines?: number;
      /**
       * The last few of those lines, long ones cut, for the person to see the
       * file being written: a client draws it as plain text. It is left out
       * while the file is not named yet, and for a file that by its name
       * usually holds secrets.
       */
      readonly tail?: string;
      /** The model wrote the request whole: from then on it waits for its turn to run. */
      readonly written?: true;
    }
  /**
   * While a command runs: the end of what it wrote so far, each in place of
   * the one before, a few times a second at most. They come after the start
   * and before the end of their request.
   */
  | {
      readonly requestId: RequestId;
      readonly call: number;
      readonly step: 'output';
      readonly name: string;
      readonly output: string;
    }
  | {
      readonly requestId: RequestId;
      readonly call: number;
      readonly step: 'end';
      readonly name: string;
      readonly state: ToolState;
      readonly summary?: string;
      /**
       * Given with the end of a tool that got something the person can read:
       * what a command wrote, as the model is given it, or the names or lines
       * a search found. It has many lines and is text of a program or a file:
       * a client draws it as plain text.
       */
      readonly output?: string;
    };

export interface ChatCloseParams {
  readonly conversationId: string;
}

export interface CancelParams {
  readonly id: RequestId;
}

export function isChatSendParams(value: unknown): value is ChatSendParams {
  return (
    isRecord(value) &&
    typeof value.conversationId === 'string' &&
    typeof value.text === 'string' &&
    value.text.trim() !== ''
  );
}

export function isChatThinkingParams(value: unknown): value is ChatThinkingParams {
  if (!isRecord(value) || !('requestId' in value)) {
    return false;
  }
  const id = value.requestId;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return false;
  }
  if (typeof value.block !== 'number' || !Number.isSafeInteger(value.block) || value.block < 0) {
    return false;
  }
  if (value.step === 'text') {
    return typeof value.text === 'string';
  }
  if (value.step === 'end') {
    return isDuration(value.elapsedMs);
  }
  return value.step === 'start';
}

/** Whether a value is short words about a tool step, or left out. */
function isToolWords(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && value.length <= MAX_TOOL_WORDS && !/[\r\n]/.test(value))
  );
}

export function isChatToolParams(value: unknown): value is ChatToolParams {
  if (!isRecord(value) || !('requestId' in value)) {
    return false;
  }
  const id = value.requestId;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return false;
  }
  if (
    !isCount(value.call) ||
    typeof value.name !== 'string' ||
    !/^[A-Za-z0-9_]{1,64}$/.test(value.name)
  ) {
    return false;
  }
  if (value.step === 'start') {
    return isToolWords(value.target);
  }
  if (value.step === 'writing') {
    return (
      isToolWords(value.target) &&
      (value.lines === undefined || isCount(value.lines)) &&
      (value.tail === undefined ||
        (typeof value.tail === 'string' && value.tail.length <= MAX_WRITING_TAIL_CHARS)) &&
      (value.written === undefined || value.written === true)
    );
  }
  if (value.step === 'output') {
    return typeof value.output === 'string' && value.output.length <= MAX_LIVE_OUTPUT_CHARS;
  }
  return (
    value.step === 'end' &&
    TOOL_STATES.includes(value.state as ToolState) &&
    isToolWords(value.summary) &&
    (value.output === undefined ||
      (typeof value.output === 'string' && value.output.length <= MAX_TOOL_OUTPUT_CHARS))
  );
}

export function isChatCloseParams(value: unknown): value is ChatCloseParams {
  return isRecord(value) && typeof value.conversationId === 'string' && value.conversationId !== '';
}

/** The most rule files one answer names: one for each folder of the workspace. */
export const MAX_RULE_FILES = 1000;

/** Whether a value is the project rules of a turn, as the core tells them. */
export function isRulesInUse(value: unknown): value is RulesInUse {
  if (!isRecord(value)) {
    return false;
  }
  const few = (files: unknown): boolean => isTurnFiles(files) && files.length <= MAX_RULE_FILES;
  return (
    few(value.files) &&
    (value.unread === undefined || few(value.unread)) &&
    (value.nested === undefined || few(value.nested)) &&
    (value.cut === undefined || value.cut === true) &&
    (value.changed === undefined || value.changed === true)
  );
}

/** The most files one answer of `chat/turnReview` names. */
export const MAX_REVIEW_FILES = 200;

/**
 * The most bytes of one side of a file that are shown. Sent in base64,
 * this much stays well inside one line of the connection.
 */
export const MAX_REVIEW_FILE_BYTES = 8 * 1024 * 1024;

/** The most characters of a reason a side of a file is not shown. */
const MAX_REVIEW_WHY = 1024;

/** The most lines, and the most characters of them, one answer of `chat/turnLines` gives. */
export const MAX_SHOWN_LINES = 2000;
export const MAX_SHOWN_CHARS = 200_000;

/** A plain file, with its size and whether it reads as text. */
export interface ReviewedFile {
  readonly state: 'file';
  readonly size: number;
  readonly text: boolean;
}

/** What a file held before the turn. Content that is missing is never taken for absence. */
export type ReviewBefore =
  | ReviewedFile
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly why: string };

/** What is at the file's path now. A path that cannot be looked at safely is `unsafe`. */
export type ReviewNow =
  ReviewedFile | { readonly state: 'absent' } | { readonly state: 'unsafe'; readonly why: string };

/** What a turn did to a file. */
const FILE_CHANGES = ['new', 'edited', 'deleted'] as const;
export type FileChange = (typeof FILE_CHANGES)[number];

/** How many lines a turn put into a file and took out of it. */
export interface LineCount {
  readonly added: number;
  readonly removed: number;
}

export interface ReviewFile extends TurnFile {
  readonly change: FileChange;
  /**
   * How the file at the end of the turn differs from the one before it,
   * whatever happened to it since. What the person saved into it while the
   * turn ran is counted too. Left out when it is not known, such as for a
   * file that is no text.
   */
  readonly lines?: LineCount;
  readonly before: ReviewBefore;
  readonly now: ReviewNow;
}

export interface ChatTurnParams {
  readonly conversationId: string;
  /** The id of the chat request whose turn is asked about. */
  readonly requestId: string | number;
}

export interface ChatTurnReviewResult {
  /** In the order of the folders, and by path in each. */
  readonly files: readonly ReviewFile[];
  /** How many files of the turn are not named: past the most one answer names, or with a name that cannot be told. */
  readonly more: number;
}

/** Asks for one file, named as `chat/turnReview` named it. */
export interface ChatTurnFileParams extends ChatTurnParams, TurnFile {}

export interface ChatTurnFileResult {
  /** The bytes the file held before the turn, in base64. */
  readonly content: string;
}

/** One line of a change, without its line end. */
export interface ChangedLine {
  readonly kind: 'context' | 'removed' | 'added';
  /** Its number from 1: in the file as it became for a line that was put in, and as it was for any other. */
  readonly number: number;
  readonly text: string;
}

export interface ChatTurnLinesResult extends LineCount {
  /** The changed lines from top to bottom, in stretches that lie apart, with a few lines around each. */
  readonly parts: readonly (readonly ChangedLine[])[];
  /** Set when there is more than one answer gives. The first of it is given. */
  readonly cut?: true;
}

const isWhy = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_REVIEW_WHY;

function isSide(value: unknown, missing: 'unavailable' | 'unsafe'): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (value.state === 'file') {
    return isCount(value.size) && typeof value.text === 'boolean';
  }
  return value.state === 'absent' || (value.state === missing && isWhy(value.why));
}

const isLineCount = (value: unknown): value is LineCount =>
  isRecord(value) && isCount(value.added) && isCount(value.removed);

export function isChatTurnParams(value: unknown): value is ChatTurnParams {
  return (
    isRecord(value) &&
    typeof value.conversationId === 'string' &&
    value.conversationId !== '' &&
    (typeof value.requestId === 'string' ||
      (typeof value.requestId === 'number' && Number.isFinite(value.requestId)))
  );
}

export function isChatTurnReviewResult(value: unknown): value is ChatTurnReviewResult {
  if (
    !isRecord(value) ||
    !isCount(value.more) ||
    !Array.isArray(value.files) ||
    value.files.length > MAX_REVIEW_FILES
  ) {
    return false;
  }
  // Walked one by one: a gap in the list is then met as what is no file.
  for (const file of value.files as unknown[]) {
    if (!isTurnFile(file)) {
      return false;
    }
    const { change, lines, before, now } = file as Partial<Record<keyof ReviewFile, unknown>>;
    if (
      !FILE_CHANGES.includes(change as FileChange) ||
      (lines !== undefined && !isLineCount(lines)) ||
      !isSide(before, 'unavailable') ||
      !isSide(now, 'unsafe')
    ) {
      return false;
    }
  }
  return true;
}

export function isChatTurnFileParams(value: unknown): value is ChatTurnFileParams {
  return isChatTurnParams(value) && isTurnFile(value);
}

export function isChatTurnFileResult(value: unknown): value is ChatTurnFileResult {
  return (
    isRecord(value) &&
    typeof value.content === 'string' &&
    // Base64 of at most the bytes that are shown.
    value.content.length <= Math.ceil(MAX_REVIEW_FILE_BYTES / 3) * 4 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value.content)
  );
}

function isChangedLine(value: unknown): value is ChangedLine {
  return (
    isRecord(value) &&
    (value.kind === 'context' || value.kind === 'removed' || value.kind === 'added') &&
    isCount(value.number) &&
    value.number > 0 &&
    typeof value.text === 'string'
  );
}

export function isChatTurnLinesResult(value: unknown): value is ChatTurnLinesResult {
  if (!isLineCount(value) || !isRecord(value) || !Array.isArray(value.parts)) {
    return false;
  }
  const parts = value.parts as unknown[];
  let lines = 0;
  for (const part of parts) {
    if (!Array.isArray(part)) {
      return false;
    }
    lines += part.length;
    if (lines > MAX_SHOWN_LINES || ![...(part as unknown[])].every(isChangedLine)) {
      return false;
    }
  }
  return value.cut === undefined || value.cut === true;
}

/** Longer than any request can take. A time above it is a fault and is not shown. */
export const MAX_ELAPSED_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether a value can be a time a request or a stretch of thinking took. */
function isDuration(value: unknown): value is number {
  return isCount(value) && value <= MAX_ELAPSED_MS;
}

/** The longest wait a client is believed to report before its request. */
const MAX_WAITED_MS = 600_000;

/**
 * The time a client says the person waited before a request. A longer wait
 * than is believed counts as the longest one, so that a very slow start is
 * still told as slow. A value that is not a count counts as nothing.
 */
export function readWaitedMs(params: unknown): number {
  const waited = isRecord(params) ? params.waitedMs : undefined;
  return isCount(waited) ? Math.min(waited, MAX_WAITED_MS) : 0;
}

/** The effort a send asks for, when it names one the core knows. */
export function readEffort(params: unknown): EffortLevel | undefined {
  const effort = isRecord(params) ? params.effort : undefined;
  return isEffortLevel(effort) ? effort : undefined;
}

/** Reads what the core measured about a request from an answer or from the data of a failure. */
export function readRequestTiming(value: unknown): Partial<RequestTiming> {
  if (!isRecord(value)) {
    return {};
  }
  // The list is taken whole or not at all: with one bad entry the order and
  // the number of stretches can no longer be trusted.
  const listed: unknown = value.thinking;
  const thinking =
    Array.isArray(listed) && listed.length > 0 && listed.every(isThinkingNote)
      ? listed.map(({ summary, elapsedMs, afterCall }) => ({
          summary,
          elapsedMs,
          ...(afterCall === undefined ? {} : { afterCall }),
        }))
      : undefined;
  return {
    ...(isDuration(value.elapsedMs) ? { elapsedMs: value.elapsedMs } : {}),
    ...(thinking === undefined ? {} : { thinking }),
  };
}

export function isConversationCreateResult(value: unknown): value is ConversationCreateResult {
  return isRecord(value) && typeof value.conversationId === 'string';
}

export function isCancelParams(value: unknown): value is CancelParams {
  if (!isRecord(value) || !('id' in value)) {
    return false;
  }
  const id = value.id;
  return id === null || typeof id === 'string' || typeof id === 'number';
}
