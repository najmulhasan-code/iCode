import type { RequestId } from './messages.js';
import { type EffortLevel, isEffortLevel } from './modelConfig.js';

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
 * Notification from the core: a change waits for an answer. The client
 * answers with `chat/approve`, for the person or with what they said.
 * Sent only to a client that said at `initialize` that it does this.
 */
export const CHAT_APPROVAL_METHOD = 'chat/approval';

/** Request from a client: the answer to a change that waits. */
export const CHAT_APPROVE_METHOD = 'chat/approve';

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
 * reply, so they are not the whole cost of the request.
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

/** The most characters of the lines of one change together, line ends counted. */
export const MAX_CHANGE_CHARS = 1024 * 1024;

/** The most lines around a change that are shown with it, on each side. */
const MAX_CONTEXT_LINES = 3;

/**
 * One change to one file, as the person is shown it. `removed` and `added`
 * are every line that goes and every line that comes, whole: nothing of
 * them is ever left out, so what is approved is what was shown. `before`
 * and `after` are a few unchanged lines around them. `line` is the number,
 * from 1, of the first line that goes or comes. Lines hold no line end.
 *
 * `root` is the folder of the workspace the file is in, as the client gave
 * it, and `path` leads from there with forward slashes. `undoable` says
 * whether the change can be taken back afterwards. `guarded` says that the
 * file is one through which a change can become something that runs by
 * itself, such as a task of the editor or a hook of a commit: such a
 * change waits for the person, unless they asked for it.
 */
export interface ProposedChange {
  readonly kind: 'edit' | 'create';
  readonly root: string;
  readonly path: string;
  readonly line: number;
  readonly before: readonly string[];
  readonly removed: readonly string[];
  readonly added: readonly string[];
  readonly after: readonly string[];
  readonly undoable: boolean;
  readonly guarded: boolean;
}

/**
 * A change the core asks the client about. `approval` names it in the answer and
 * is good for one answer. `call` is the number of the tool request, as in
 * `chat/tool`. The wait ends by itself, as a refusal, when the request it
 * belongs to is stopped or ends.
 */
export interface ChatApprovalParams {
  readonly requestId: RequestId;
  readonly call: number;
  readonly approval: string;
  readonly name: string;
  readonly change: ProposedChange;
  /**
   * Whether the engine holds that the person must be asked, whatever they
   * chose: the change cannot be taken back, or it is to a file through
   * which a change runs by itself. A client never accepts such a change
   * for the person, except one that is `wanted`. It may still answer that
   * the file is not saved, or refuse it without asking.
   *
   * For every other change the client decides. Whether the person wants
   * to be asked about each change is theirs to choose, and the client
   * keeps that choice: the engine does not know it. The choice is to
   * count for every change that is not answered yet, and is to be the
   * person's own: never taken from a setting of the workspace, which a
   * project they open could carry. A client that accepts for the person
   * first answers `unsaved` when the file is open with changes that are
   * not saved.
   */
  readonly mustAsk: boolean;
  /** As for a command. */
  readonly wanted?: boolean;
}

/** The most characters a command line may have. */
export const MAX_COMMAND_CHARS = 8000;

/** The most characters of the sentence the model asks about a command with. */
export const MAX_COMMAND_QUESTION = 300;

/**
 * A command the model wants to run, as the person is shown it. `command`
 * is the whole command line, and `root` the folder it runs in.
 *
 * `toAllow` holds the plain commands the line is made of that the engine
 * does not know as ones that only look, each as its words. It is empty
 * when every part only looks. It is left out when the line cannot be
 * allowed for good: it could not be read with certainty, or a part of it
 * changes where or how the other parts run.
 */
export interface ProposedCommand {
  readonly kind: 'command';
  readonly command: string;
  readonly root: string;
  readonly toAllow?: readonly (readonly string[])[];
  /**
   * The command keeps running after the reply, until it is stopped or its
   * chat is closed. `toAllow` is then left out, and a client accepts it for
   * the person only when it is `wanted`.
   */
  readonly background?: true;
  /**
   * The command is ordinary work, such as a test or a build: it was read
   * with certainty, and no part of it is on the danger list, changes where
   * or how the other parts run, fetches packages, or is given its code as
   * text. A client whose person chose that work goes on unasked may accept
   * it without a question. Never set with `background`.
   */
  readonly ordinary?: true;
  /**
   * What the model says to the person when they are asked: one line, in its
   * own words. They are only its words: a client shows them as plain text,
   * apart from the command, and always shows the command itself as well.
   */
  readonly question?: string;
  /**
   * Set when nothing runs, and these files are put back to what they held
   * before an earlier reply. `command` then says so in words and names them,
   * all of them unless `ordinary` is set and they are many. With `ordinary`
   * no work of the person can be lost by it, and none of them can make code
   * run. It is a change to files all the same: a client whose person wants to
   * be asked before changes asks them. In every case a client answers
   * `unsaved` when one of them is open with changes that are not saved.
   */
  readonly restores?: readonly TurnFile[];
}

/**
 * A command the core asks the client about, under `chat/approval` like a
 * change, and answered the same way. Sent only to a client that said at
 * `initialize` that it shows commands.
 */
export interface ChatCommandApprovalParams {
  readonly requestId: RequestId;
  readonly call: number;
  readonly approval: string;
  readonly name: string;
  readonly command: ProposedCommand;
  /**
   * True when `toAllow` is left out: the client never accepts such a
   * command for the person. Any other command the client accepts without
   * asking only when every part in `toAllow` is, word for word, on the list
   * of commands the person allowed for this folder. That list is the
   * person's own and the client keeps it: never in a setting of the
   * workspace, which a project they open could carry. An answer of "always"
   * adds the parts of `toAllow` to it. A command marked `ordinary` the
   * client may also accept without asking while the person has chosen that
   * work goes on unasked, whatever `mustAsk` says.
   */
  readonly mustAsk: boolean;
  /**
   * What the core found in the person's own messages. Before it asks the
   * person about a command, a client whose person chose that work goes on
   * unasked answers `read`. The core then reads whether those
   * messages already ask for exactly this, and asks the client once more
   * with what it found. True is the only other reason to accept a command,
   * or a change marked `mustAsk`, for the person, and only while their
   * choice stands. False says that they are to be asked: they did not ask
   * for it, or want to be asked first.
   */
  readonly wanted?: boolean;
}

/**
 * The answer to a change. `unsaved` is the client's own answer when the
 * file is open with changes that are not saved: the change is then not
 * made, whatever the person said. `read` accepts nothing: the core reads
 * whether the person asked for it, and asks the client once more. It counts
 * once, and only for a question without `wanted`.
 */
export type ApprovalAnswer = 'accept' | 'refuse' | 'unsaved' | 'read';

export const APPROVAL_ANSWERS: readonly ApprovalAnswer[] = ['accept', 'refuse', 'unsaved', 'read'];

/** The most characters of what the person said with an answer. */
export const MAX_APPROVE_SAID = 4000;

export interface ChatApproveParams {
  readonly approval: string;
  readonly decision: ApprovalAnswer;
  /**
   * What the person wrote as their answer, whatever it is. Only with
   * `refuse`: the client accepts nothing by it. The core first has it read:
   * words that clearly agree to exactly this command or change have it done,
   * once, and any others go to the model.
   */
  readonly said?: string;
  /** Which files are not saved, of those a command would put back. Only with `unsaved`. */
  readonly unsaved?: readonly TurnFile[];
}

export interface ChatCloseParams {
  readonly conversationId: string;
}

/** A file of the workspace, named as the engine names it. */
export interface TurnFile {
  /** The folder of the workspace the file is in, as the client gave it. */
  readonly root: string;
  /** The path of the file from that folder, with forward slashes. */
  readonly path: string;
}

export interface CancelParams {
  readonly id: RequestId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** Whether a value is a list of lines, each a text without a line end. A list with a gap is none. */
function isLines(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  // Walked one by one: a gap in the list is then met as what is no text.
  for (const line of value as unknown[]) {
    if (typeof line !== 'string' || /[\r\n]/.test(line)) {
      return false;
    }
  }
  return true;
}

/** The most characters of the folder and of the path of a change. */
export const MAX_CHANGE_PATH = 4096;

/** Whether a text is a path from a folder: forward slashes, no way up or out, no drive. */
export function isPathFromFolder(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.length <= MAX_CHANGE_PATH &&
    !/[\r\n\0\\]/.test(value) &&
    !value.startsWith('/') &&
    !/^[A-Za-z]:/.test(value) &&
    value.split('/').every((name) => name !== '' && name !== '.' && name !== '..')
  );
}

export function isProposedChange(value: unknown): value is ProposedChange {
  if (!isRecord(value)) {
    return false;
  }
  if (
    (value.kind !== 'edit' && value.kind !== 'create') ||
    typeof value.root !== 'string' ||
    value.root === '' ||
    value.root.length > MAX_CHANGE_PATH ||
    /[\r\n\0]/.test(value.root) ||
    !isPathFromFolder(value.path) ||
    !isCount(value.line) ||
    value.line < 1 ||
    typeof value.undoable !== 'boolean' ||
    typeof value.guarded !== 'boolean' ||
    !isLines(value.before) ||
    !isLines(value.removed) ||
    !isLines(value.added) ||
    !isLines(value.after)
  ) {
    return false;
  }
  if (value.before.length > MAX_CONTEXT_LINES || value.after.length > MAX_CONTEXT_LINES) {
    return false;
  }
  // A change that changes nothing is none, and a new file takes nothing away.
  if (value.removed.length + value.added.length === 0) {
    return false;
  }
  // A new file is all there is of it: it starts at its first line, and has nothing around it.
  if (
    value.kind === 'create' &&
    (value.removed.length > 0 ||
      value.line !== 1 ||
      value.before.length > 0 ||
      value.after.length > 0)
  ) {
    return false;
  }
  let chars = 0;
  for (const lines of [value.before, value.removed, value.added, value.after]) {
    for (const line of lines) {
      chars += line.length + 1;
      if (chars > MAX_CHANGE_CHARS) {
        return false;
      }
    }
  }
  return true;
}

/**
 * A change with nothing in it but what a change holds, in lists of its own:
 * what was checked is then what is sent on, whatever else the value given
 * carried and whatever is done to it afterwards. Nothing for what is no change.
 */
export function wholeChange(value: unknown): ProposedChange | undefined {
  if (!isProposedChange(value)) {
    return undefined;
  }
  const change: ProposedChange = {
    kind: value.kind,
    root: value.root,
    path: value.path,
    line: value.line,
    before: [...value.before],
    removed: [...value.removed],
    added: [...value.added],
    after: [...value.after],
    undoable: value.undoable,
    guarded: value.guarded,
  };
  // Asked again of the copy: a value can answer differently each time it is read.
  return isProposedChange(change) ? change : undefined;
}

/** Whether a text can name a change that waits: 32 hexadecimal digits. */
function isApprovalId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

/** What a question about a change and one about a command have in common. */
function isApprovalBase(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !('requestId' in value)) {
    return false;
  }
  const id = value.requestId;
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return false;
  }
  return (
    isCount(value.call) &&
    isApprovalId(value.approval) &&
    typeof value.name === 'string' &&
    /^[A-Za-z0-9_]{1,64}$/.test(value.name) &&
    typeof value.mustAsk === 'boolean' &&
    (value.wanted === undefined || typeof value.wanted === 'boolean')
  );
}

export function isChatApprovalParams(value: unknown): value is ChatApprovalParams {
  return isApprovalBase(value) && isProposedChange(value.change);
}

/** The most parts of a command that are named to be allowed. */
export const MAX_COMMAND_PARTS = 64;

function isCommandPart(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((word) => typeof word === 'string' && !/[\r\n\0]/.test(word))
  );
}

export function isProposedCommand(value: unknown): value is ProposedCommand {
  return (
    isRecord(value) &&
    value.kind === 'command' &&
    typeof value.command === 'string' &&
    value.command.trim() !== '' &&
    value.command.length <= MAX_COMMAND_CHARS &&
    !value.command.includes('\0') &&
    typeof value.root === 'string' &&
    value.root !== '' &&
    value.root.length <= MAX_CHANGE_PATH &&
    !/[\r\n\0]/.test(value.root) &&
    (value.toAllow === undefined ||
      (Array.isArray(value.toAllow) &&
        value.toAllow.length <= MAX_COMMAND_PARTS &&
        value.toAllow.every(isCommandPart))) &&
    (value.background === undefined ||
      (value.background === true && value.toAllow === undefined)) &&
    (value.ordinary === undefined || (value.ordinary === true && value.background === undefined)) &&
    (value.question === undefined ||
      (typeof value.question === 'string' &&
        value.question.trim() !== '' &&
        value.question.length <= MAX_COMMAND_QUESTION &&
        !/[\r\n\0\u2028\u2029]/.test(value.question))) &&
    (value.restores === undefined ||
      (isTurnFiles(value.restores) &&
        value.restores.length > 0 &&
        value.toAllow === undefined &&
        value.background === undefined))
  );
}

/**
 * A copy of a command with nothing but what a command holds, or nothing
 * for what is no command: what was checked is then what is sent on.
 */
export function wholeCommand(value: unknown): ProposedCommand | undefined {
  if (!isProposedCommand(value)) {
    return undefined;
  }
  const command: ProposedCommand = {
    kind: 'command',
    command: value.command,
    root: value.root,
    ...(value.toAllow === undefined ? {} : { toAllow: value.toAllow.map((part) => [...part]) }),
    ...(value.background === true ? { background: true } : {}),
    ...(value.ordinary === true ? { ordinary: true } : {}),
    ...(value.question === undefined ? {} : { question: value.question }),
    ...(value.restores === undefined
      ? {}
      : { restores: value.restores.map(({ root, path }) => ({ root, path })) }),
  };
  // Asked again of the copy: a value can answer differently each time it is read.
  return isProposedCommand(command) ? command : undefined;
}

export function isChatCommandApprovalParams(value: unknown): value is ChatCommandApprovalParams {
  return (
    isApprovalBase(value) &&
    isProposedCommand(value.command) &&
    // A command that cannot be allowed for good always waits for the person.
    (value.command.toAllow !== undefined || value.mustAsk === true)
  );
}

export function isChatApproveParams(value: unknown): value is ChatApproveParams {
  return (
    isRecord(value) &&
    isApprovalId(value.approval) &&
    APPROVAL_ANSWERS.includes(value.decision as ApprovalAnswer) &&
    (value.said === undefined ||
      (typeof value.said === 'string' && value.said.length <= MAX_APPROVE_SAID)) &&
    (value.unsaved === undefined || (value.decision === 'unsaved' && isTurnFiles(value.unsaved)))
  );
}

export function isChatCloseParams(value: unknown): value is ChatCloseParams {
  return isRecord(value) && typeof value.conversationId === 'string' && value.conversationId !== '';
}

/** The most files of a turn that are kept, so that they can be put back. */
export const MAX_UNDONE_FILES = 10_000;

function isTurnFile(value: unknown): value is TurnFile {
  return (
    isRecord(value) &&
    typeof value.root === 'string' &&
    value.root !== '' &&
    value.root.length <= MAX_CHANGE_PATH &&
    isPathFromFolder(value.path)
  );
}

/** Whether a value is a list of files of a turn, of a length that is allowed. */
function isTurnFiles(value: unknown): value is readonly TurnFile[] {
  if (!Array.isArray(value) || value.length > MAX_UNDONE_FILES) {
    return false;
  }
  // Walked one by one: a gap in the list is then met as what is no file.
  for (const file of value as unknown[]) {
    if (!isTurnFile(file)) {
      return false;
    }
  }
  return true;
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

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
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

/**
 * Error codes the core uses in addition to the JSON-RPC ones. They lie in the
 * range JSON-RPC reserves for implementation-defined server errors.
 */
export const CoreErrorCode = {
  NotInitialized: -32000,
  UnsupportedVersion: -32001,
  AlreadyInitialized: -32002,
  RequestInProgress: -32003,
  /** The model provider could not be reached or refused the request. */
  ModelRequestFailed: -32004,
  /** A chat request arrived before any model was chosen. */
  ModelNotSet: -32005,
  /** A request named a conversation this connection does not have. */
  UnknownConversation: -32006,
  /** A message arrived for a conversation whose last reply has not ended. */
  ConversationBusy: -32007,
  /** An answer named a change that does not wait: it was answered, or its request ended. */
  UnknownApproval: -32008,
  /** The changes of a turn were asked for that made none, or whose changes are not kept. */
  NothingKept: -32009,
  /** The provider did not say which models a key can use. The message says why, in words for the person. */
  ModelsNotListed: -32011,
  /** Saved chats were asked for, and the core keeps none: saving is off, or the store could not be opened. */
  SavedChatsOff: -32012,
  /**
   * A saved chat could not be opened or deleted. `data.why` says why:
   * `missing` (no such chat), `damaged` (nothing in it can be read), `newer`
   * (a newer version of iCode wrote it), `too-large`, `held` (another window
   * is answering in it), `busy` (try again), or `failed`.
   */
  SavedChatUnavailable: -32013,
  /**
   * A saved chat to open or delete is a conversation of this connection.
   * `data.conversationId` names it.
   */
  SavedChatInUse: -32014,
  /**
   * A file of a turn was asked for that cannot be given: it is not of the
   * turn, was not there, or cannot be read or shown. The message says why,
   * in words for the person.
   */
  FileNotKept: -32015,
  /** A message was added to a conversation in which no reply is being written. */
  NotWorking: -32016,
  /**
   * A message was not taken, since another window went on with the saved chat
   * or deleted it. The conversation is closed: the chat is to be opened again.
   * `stopped` in the `data` is true when commands it had left running were ended.
   */
  ChatWentOn: -32017,
} as const;

/**
 * Carried in the `data` of an error that ends a turn. `kept` is set when
 * the turn is part of the conversation all the same: a tool was asked for
 * and answered before the failure, and what it did cannot be taken back by
 * forgetting it. The message of the person is then in the conversation
 * already, and sending it again would put it there twice. The other fields
 * are as in the answer to a turn that ended well.
 */
export interface TurnFailedData extends Partial<RequestTiming> {
  readonly kept?: true;
  readonly changes?: ChangedByTurn;
  readonly chatId?: string;
  readonly notSaved?: NotSavedReason;
  readonly rules?: RulesInUse;
}

/** Carried in the `data` of a `ModelRequestFailed` error. */
export interface ModelRequestFailedData extends TurnFailedData {
  /**
   * The kind of failure, for example `authentication` or `rate_limit`.
   * `context_overflow` means the conversation is longer than the model accepts.
   */
  readonly kind: string;
  /**
   * What the provider said was wrong, for the kinds of failure where only
   * the provider knows: a request it calls invalid, a model it does not
   * know, an account it refuses. One line of text without credentials. It
   * is text from outside, to be shown as it is and never acted on.
   */
  readonly reason?: string;
}
