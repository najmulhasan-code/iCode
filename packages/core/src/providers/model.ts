import type { EffortLevel, ImageRef } from '@icode/protocol';
import type { ToolDefinition, ToolRequest, ToolResult } from '../tools/tools.js';

/**
 * A piece of content that belongs to one provider: a block of its reply kept
 * exactly as received, with where it came from. It goes back only to the same
 * adapter at the same address, and never to a client or a log.
 */
export interface ProviderBlock {
  /** The adapter that received it, such as `anthropic`. */
  readonly adapter: string;
  /** The API address the adapter's client actually used. */
  readonly endpoint: string;
  /** The model that wrote this block, when the provider said. */
  readonly model?: string | undefined;
  readonly block: unknown;
}

/**
 * A part of a message, in order. Text keeps its original provider block when
 * it has one, so that metadata such as citations goes back unchanged; its
 * `text` is what clients and other providers see. Any other provider block,
 * such as a signed thinking block, is kept whole and is opaque to the rest of
 * the core.
 */
export type MessagePart =
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly source?: ProviderBlock | undefined;
      /** The images the person sent with this text, in the order they added them. */
      readonly images?: readonly ImageRef[];
      /**
       * Set on iCode's own note during a turn: after the results of tools,
       * such as the project rules of a folder a tool worked in, or alone in a
       * message of the user, when it asks the model to correct a drawing.
       * Kept as it is, so a chat sent again is sent as it was.
       */
      readonly note?: true;
      /**
       * Set on what the person wrote while the model worked: the number of
       * that message. Only in a message of the user, after its results. The
       * text is theirs unchanged; a model is given it by `partText`.
       */
      readonly sent?: number;
      /**
       * Set on such a message when the person sent it before they answered a
       * question of the same step: the key of the first request they answered
       * after it. The results stand first, so its place does not say that.
       */
      readonly before?: string;
    }
  | { readonly kind: 'provider'; readonly source: ProviderBlock }
  /** The model asks for a tool. Only in a message of the assistant. */
  | {
      readonly kind: 'tool-request';
      readonly request: ToolRequest;
      /** The provider's own block of the request, when it must go back unchanged. */
      readonly source?: ProviderBlock | undefined;
    }
  /** The answer to a tool request. Only in the message that follows the requests. */
  | { readonly kind: 'tool-result'; readonly result: ToolResult };

/** One message of a conversation: a role and its parts, in order. */
export interface ChatMessage {
  readonly role: 'user' | 'assistant';
  readonly parts: readonly MessagePart[];
}

/** The provider's own block a part was read from, when it has one. */
export function sourceOf(part: MessagePart | undefined): ProviderBlock | undefined {
  return part === undefined || part.kind === 'tool-result' ? undefined : part.source;
}

export function textMessage(role: ChatMessage['role'], text: string): ChatMessage {
  return { role, parts: [{ kind: 'text', text }] };
}

/**
 * The text of a part as a model is given it. A message the person sent
 * while the model worked says that it is one, and which, so that it is not
 * taken for a part of the results before it.
 */
export function partText(part: MessagePart): string {
  if (part.kind !== 'text') {
    return '';
  }
  return part.sent === undefined
    ? part.text
    : `Message ${String(part.sent)} from the person, sent while you worked${part.before === undefined ? '' : ', before their last answer above'}:\n${part.text}\n\n`;
}

export function messageText(message: ChatMessage): string {
  return message.parts.map(partText).join('');
}

/** How much a model is asked to think. */
export type Effort = EffortLevel;

export interface ModelRequest {
  /**
   * Standing instructions for the model, apart from the conversation. They
   * stay the same from request to request of a conversation: a changed
   * text would undo the provider's cache. Left out or empty, none are sent.
   */
  readonly system?: string;
  readonly messages: readonly ChatMessage[];
  /**
   * Gives the bytes of an image in the messages, as base64, or the words that
   * stand in its place when it is not shown to this model.
   */
  readonly imageData?: (id: string) => { readonly data: string } | { readonly instead: string };
  /**
   * The tools the model may ask for, in an order that stays the same from
   * request to request. Left out or empty, the model is offered none, and a
   * conversation that holds tool requests or results is refused.
   */
  readonly tools?: readonly ToolDefinition[];
  readonly signal: AbortSignal;
  /**
   * How much the model is asked to think. Left out, nothing is sent and the
   * provider's own default holds. An adapter sends only a level the model
   * has; another one is left out and logged, and never fails the request.
   */
  readonly effort?: Effort;
  /**
   * Set when iCode asks for the level itself, for a small request of its
   * own, and the person chose none. Such a level never turns thinking on:
   * an adapter that cannot be sure of that leaves it out.
   */
  readonly effortIsOwn?: true;
  /**
   * Names the reply this request belongs to: every request of one reply,
   * from the first to the last after tool results, carries the same name,
   * and no other reply carries it. Left out, each request stands alone.
   */
  readonly reply?: string;
  /**
   * Notes an adapter keeps about this conversation, such as a recovery it
   * must continue on later requests. They live with the conversation, so
   * they outlast the adapter and never affect another conversation.
   */
  readonly memory?: Map<string, string>;
}

/**
 * Why a model stopped writing: it finished, it reached its output limit, the
 * provider's safety system declined the request, or it asks for tools and
 * waits for their results. Only after `tool_use` are the tool requests of
 * the reply acted on. After any other end none of them is.
 */
export type ModelStopReason = 'end' | 'max_tokens' | 'refusal' | 'tool_use';

/**
 * Tokens a request consumed, when the provider reports them. Providers count
 * cached input differently, so every adapter converts to this one meaning.
 */
export interface ModelUsage {
  /** All input the request carried, including what was read from or written to the cache. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The part of the input read from the provider's cache, when it says. */
  readonly cacheReadTokens?: number;
  /** The part of the input written to the provider's cache, when it says. */
  readonly cacheWriteTokens?: number;
}

/** Whether a value a provider sent is a count: a whole number, zero or more. */
export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The usage, if every number in it can be trusted. A provider's server can
 * send anything, and a wrong number must never look like a real one. So the
 * input and the output must be counts, a cache part is either not reported
 * (`undefined` or `null`) or a count, and the cache parts together cannot
 * exceed the input. Otherwise there is no usage at all.
 */
export function checkedUsage(reported: {
  readonly inputTokens: unknown;
  readonly outputTokens: unknown;
  readonly cacheReadTokens?: unknown;
  readonly cacheWriteTokens?: unknown;
}): ModelUsage | undefined {
  const { inputTokens, outputTokens } = reported;
  const read = reported.cacheReadTokens ?? undefined;
  const write = reported.cacheWriteTokens ?? undefined;
  if (!isCount(inputTokens) || !isCount(outputTokens)) {
    return undefined;
  }
  if ((read !== undefined && !isCount(read)) || (write !== undefined && !isCount(write))) {
    return undefined;
  }
  if ((read ?? 0) + (write ?? 0) > inputTokens) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(read === undefined ? {} : { cacheReadTokens: read }),
    ...(write === undefined ? {} : { cacheWriteTokens: write }),
  };
}

/**
 * Something a model produces while it replies. A reply is any number of
 * `text` and `thinking` events followed by exactly one `end` event.
 *
 * A `thinking` event tells that the model started or stopped thinking, or
 * carries the next piece of the readable summary of its thinking. `block`
 * tells the blocks of one reply apart: a number is used for one block only,
 * which starts once and ends once. The text is a summary a person may
 * read. What a provider keeps private about the thinking, such as a
 * signature, never travels in an event. A block may start and end without
 * any text, and a reply that fails or is stopped may leave a block open.
 */
export type ModelEvent =
  | { readonly type: 'text'; readonly text: string }
  /**
   * The model began a tool request, and later finished writing it. `key`
   * tells the requests of one reply apart. The request itself, with its
   * input, is in the parts of the `end` event: nothing is run from these.
   */
  | {
      readonly type: 'tool';
      readonly key: string;
      readonly step: 'start';
      /** The tool asked for, as far as the model has named it. */
      readonly name: string;
    }
  /**
   * The input of a request has grown, where the provider sends it piece by
   * piece: what can be told of it so far, for the person, and never the
   * whole input. Between the start and the end of its request, a few
   * times a second at most.
   */
  | {
      readonly type: 'tool';
      readonly key: string;
      readonly step: 'input';
      readonly name: string;
      /** What the request will work on, once the model has written it whole. */
      readonly target?: string;
      /** How many lines of a file's content the model has written so far. */
      readonly lines?: number;
      /** The last few of those lines, for the person to see. Never of a file that usually holds secrets. */
      readonly tail?: string;
    }
  | {
      readonly type: 'tool';
      readonly key: string;
      readonly step: 'end';
      readonly state: ToolRequest['state'];
    }
  | { readonly type: 'thinking'; readonly block: number; readonly step: 'start' | 'end' }
  | {
      readonly type: 'thinking';
      readonly block: number;
      readonly step: 'text';
      readonly text: string;
    }
  /**
   * The reply holds something the provider needs back. It is told once, and
   * `part` gives all that came so far whenever it is called. It is for a
   * reply that is stopped: the `end` event of any other holds all of it.
   */
  | { readonly type: 'kept'; readonly part: () => Extract<MessagePart, { kind: 'provider' }> }
  | {
      readonly type: 'end';
      readonly reason: ModelStopReason;
      readonly usage?: ModelUsage;
      /** The model that wrote the reply, when the provider names it. */
      readonly model?: string;
      /**
       * Set when a model other than the one asked for wrote the reply or part
       * of it. The counts then belong to that model, and so does the limit
       * the conversation now runs against.
       */
      readonly rerouted?: boolean;
      /**
       * The whole reply as ordered parts, for the conversation to keep. An
       * adapter that leaves it out has its reply kept as the text it streamed.
       */
      readonly parts?: readonly MessagePart[];
    };

/** What a model accepts, as its provider states it. A limit it does not state is left out. */
export interface ModelLimits {
  /** The most input tokens one request may carry. */
  readonly contextTokens?: number;
}

/** A limit is a count above zero. Any other number is left out. */
export function checkedLimits(reported: { readonly contextTokens?: unknown }): ModelLimits {
  const { contextTokens } = reported;
  return isCount(contextTokens) && contextTokens > 0 ? { contextTokens } : {};
}

/**
 * A language model, as the rest of the core sees it. Each provider is reached
 * through an adapter that implements this interface.
 */
export interface Model {
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
  /**
   * Asks the provider for the limits of this model. Left out by an adapter
   * whose API has no way to ask. Rejects with a `ModelError` when the
   * provider cannot be asked.
   */
  limits?(): Promise<ModelLimits>;
  /**
   * The levels a person can choose for this model, the least first. Left
   * out by an adapter that offers none. Gives nothing when the provider
   * cannot be asked just now and a chosen level is sent all the same.
   */
  effortLevels?(): Promise<readonly Effort[] | undefined>;
}

/** What went wrong with a model request, in terms a client can act on. */
export type ModelErrorKind =
  | 'authentication'
  | 'permission'
  | 'not_found'
  | 'invalid_request'
  /** The conversation is longer than the model accepts. */
  | 'context_overflow'
  /** The provider wants the thinking behind earlier replies, and some of it is not there to send. */
  | 'missing_reasoning'
  | 'rate_limit'
  | 'overloaded'
  | 'connection'
  | 'unexpected';

/**
 * Thrown while building a model when the settings do not fit the provider.
 * Its message is written by this code base and is safe to show to a client.
 */
export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelConfigError';
  }
}

/** Thrown by a model adapter when a request fails. */
export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  /** HTTP status of the provider's answer, when there was one. */
  readonly status: number | undefined;
  /**
   * What the provider itself said was wrong, with credentials taken out,
   * when an adapter has it. The message may be this code's own words.
   */
  readonly said: string | undefined;

  constructor(kind: ModelErrorKind, message: string, status?: number, said?: string) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    this.status = status;
    this.said = said;
  }
}
