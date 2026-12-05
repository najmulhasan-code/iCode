import type { RequestId } from './messages.js';

/** Request: start a new, empty conversation. The core answers with its id. */
export const CONVERSATION_CREATE_METHOD = 'conversation/create';

/**
 * Request: add one user message to a conversation, send the conversation to
 * the model and stream the reply.
 */
export const CHAT_SEND_METHOD = 'chat/send';

/** Notification from the core: the next piece of the reply to a chat request. */
export const CHAT_DELTA_METHOD = 'chat/delta';

/**
 * Notification from the core: the model started or stopped thinking, or the
 * next piece of the readable summary of its thinking.
 */
export const CHAT_THINKING_METHOD = 'chat/thinking';

/** Notification from the core: a tool the model asked for started, or ended. */
export const CHAT_TOOL_METHOD = 'chat/tool';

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

export interface ChatSendResult extends Partial<RequestTiming> {
  readonly stopReason: StopReason;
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
}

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
  | {
      readonly requestId: RequestId;
      readonly call: number;
      readonly step: 'end';
      readonly name: string;
      readonly state: ToolState;
      readonly summary?: string;
    };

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
  return (
    value.step === 'end' &&
    TOOL_STATES.includes(value.state as ToolState) &&
    isToolWords(value.summary)
  );
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Longer than any request can take. A time above it is a fault and is not shown. */
export const MAX_ELAPSED_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether a value can be a time a request or a stretch of thinking took. */
function isDuration(value: unknown): value is number {
  return isCount(value) && value <= MAX_ELAPSED_MS;
}

/** The longest wait a client is believed to report before its request. */
export const MAX_WAITED_MS = 600_000;

/**
 * The time a client says the person waited before a request. A longer wait
 * than is believed counts as the longest one, so that a very slow start is
 * still told as slow. A value that is not a count counts as nothing.
 */
export function readWaitedMs(params: unknown): number {
  const waited = isRecord(params) ? params.waitedMs : undefined;
  return isCount(waited) ? Math.min(waited, MAX_WAITED_MS) : 0;
}

/** Reads what the core measured about a request from an answer or from the data of a failure. */
export function readRequestTiming(value: unknown): Partial<RequestTiming> {
  if (!isRecord(value)) {
    return {};
  }
  const isNote = (note: unknown): note is ThinkingNote =>
    isRecord(note) && typeof note.summary === 'string' && isDuration(note.elapsedMs);
  // The list is taken whole or not at all: with one bad entry the order and
  // the number of stretches can no longer be trusted.
  const listed: unknown = value.thinking;
  const thinking =
    Array.isArray(listed) && listed.length > 0 && listed.every(isNote)
      ? listed.map(({ summary, elapsedMs }) => ({ summary, elapsedMs }))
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
} as const;

/**
 * Carried in the `data` of an error that ends a turn. `kept` is set when
 * the turn is part of the conversation all the same: a tool was asked for
 * and answered before the failure, and what it did cannot be taken back by
 * forgetting it. The message of the person is then in the conversation
 * already, and sending it again would put it there twice.
 */
export interface TurnFailedData extends Partial<RequestTiming> {
  readonly kept?: true;
}

/** Carried in the `data` of a `ModelRequestFailed` error. */
export interface ModelRequestFailedData extends TurnFailedData {
  /**
   * The kind of failure, for example `authentication` or `rate_limit`.
   * `context_overflow` means the conversation is longer than the model accepts.
   */
  readonly kind: string;
}
