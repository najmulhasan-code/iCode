import Anthropic from '@anthropic-ai/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { EFFORT_LEVELS } from '@icode/protocol';
import { ONLY_HIGH, RefusedLevels, levelCheck } from './effort.js';
import {
  type ChatMessage,
  type Effort,
  type MessagePart,
  type Model,
  ModelError,
  type ModelErrorKind,
  type ModelEvent,
  type ModelLimits,
  type ModelRequest,
  type ModelStopReason,
  type ModelUsage,
  checkedLimits,
  checkedUsage,
  isCount,
  messageText,
  sourceOf,
} from './model.js';
import {
  ANTHROPIC_ADDRESS,
  REQUEST_OPTIONS,
  apartFromEnvironment,
  requestAddress,
} from './endpoint.js';
import {
  MAX_KEPT_TOOL_REQUESTS,
  MAX_TOOL_INPUT_BYTES,
  type ToolDefinition,
  type ToolRequest,
  completedToolRequest,
  incompleteToolRequest,
  unpairedTools,
} from '../tools/tools.js';
import { kindForStatus } from './modelErrors.js';
import { InputWatch } from './toolInputProgress.js';

export interface AnthropicModelOptions {
  readonly apiKey: string;
  /** Model id, as the provider names it. */
  readonly model: string;
  /** Upper limit on the tokens of one reply. */
  readonly maxTokens?: number;
  /** Address of the API, for a proxy or a test server. */
  readonly baseURL?: string;
  /** How often a failed request is retried. The SDK's default is two. */
  readonly maxRetries?: number;
  /**
   * Whether requests carry the automatic cache mark. On unless set to false,
   * which is for a gateway that does not accept the field.
   */
  readonly cache?: boolean;
  /** The time in milliseconds. By default the system clock. */
  readonly now?: () => number;
  /**
   * How long a request waits for the provider's answer about the model
   * before it goes ahead on what this code knows by itself.
   */
  readonly describeWaitMs?: number;
  /** Writes a line to the core's log. Never given content from a reply. */
  readonly log?: (text: string) => void;
  /** The levels refused so far, shared with the other models and the list of models. */
  readonly refusedLevels?: RefusedLevels;
}

/** Streaming has no response timeout to fit under, so the reply gets room. */
const DEFAULT_MAX_TOKENS = 64_000;

/**
 * Lets the API continue a request on another model when its safety system
 * declines it. The continuation is billed at that model's rate.
 */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** The name this adapter puts on the provider blocks it keeps. */
const ADAPTER = 'anthropic';

/**
 * Models that check that the history before each replayed thinking block is
 * unchanged, and that accept the controls for what happens when it is not.
 * The API has no way to ask a model for this, so it is a list.
 *
 * The list has a second use, as a fallback. Whether a model accepts adaptive
 * thinking is asked from the provider. When the provider cannot be asked,
 * the models listed here are known to accept it, and every other model gets
 * no thinking setting, because an older model rejects it. These models take
 * levels too, so a chosen one is sent while the answer about them is missing.
 */
const HISTORY_CHECKED = new Set([
  'claude-fable-5-2',
  'claude-mythos-5-2',
  'claude-fable-5-1',
  'claude-mythos-5-1',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
]);

/** Lets a request say what happens to a thinking block that fails that check. */
const BINDING_BETA = 'thinking-binding-controls-2026-08-01';

/** The API's wording when a replayed thinking block no longer matches its conversation. */
const PREFIX_MISMATCH = /bound to a different conversation/i;

/**
 * The API's wording when the input alone is longer than the model accepts. It
 * answers with status 400 and no code of its own for this case.
 */
const TOO_LONG = /prompt is too long/i;

/**
 * A refused request whose reason names the effort, or the field it is sent
 * in, which holds nothing else. The API has no code of its own for it.
 */
const EFFORT_REFUSED = /\b(?:effort|output_config)\b/i;

/** A provider that does not answer a question about a model must not hold anything up. */
const LIMITS_TIMEOUT_MS = 10_000;

/** How long a request waits for that answer before it goes ahead without it. */
const DESCRIBE_WAIT_MS = 2_000;

/** How long the question waits after a failure that can pass. */
const DESCRIBE_RETRY_MS = 60_000;

/** Failures of the provider that can be gone a little later. */
const PASSING_FAILURES: ReadonlySet<ModelErrorKind> = new Set([
  'rate_limit',
  'overloaded',
  'connection',
]);

/**
 * What the provider says about a model, or why it could not say. Whether the
 * model accepts adaptive thinking is yes, no, or not said: an answer that
 * leaves it out, or says it in an unexpected shape, is not a no.
 */
type Described =
  | {
      readonly limits: ModelLimits;
      readonly adaptiveThinking: boolean | undefined;
      readonly effort: EffortPlan;
      readonly levels: readonly Effort[];
    }
  | { readonly error: ModelError };

/**
 * What a person's choice of effort becomes for one model: one of its named
 * levels, a budget of thinking tokens for High on a model that has no
 * levels, or nothing at all.
 */
export type EffortPlan =
  | { readonly kind: 'levels'; readonly levels: readonly Effort[] }
  | { readonly kind: 'budget'; readonly budget: number }
  | { readonly kind: 'none' };

/** Asks the API to let thinking go on between tool calls, on a model with a thinking budget. */
const INTERLEAVED_BETA = 'interleaved-thinking-2025-05-14';

/** The most thinking a budget asks for, and the least the API accepts. */
const MOST_BUDGET = 16_000;
const LEAST_BUDGET = 1_024;

/** Reads one value along a path from an answer whose shape is not trusted. */
function readPath(info: unknown, keys: readonly string[]): unknown {
  let value: unknown = info;
  for (const key of keys) {
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * The effort plan of a model, from what the provider says about it. The
 * levels it says the model takes, when it takes any. Else a budget for High when it says the model takes thinking with a budget, and its output
 * ceiling leaves room for one: half of what a reply may hold, at most
 * 16,000 and at least the 1,024 the API asks for. Else nothing.
 */
export function effortPlan(info: unknown, maxTokens: number): EffortPlan {
  const says = (...keys: string[]): boolean => readPath(info, ['capabilities', ...keys]) === true;
  const levels = says('effort', 'supported')
    ? EFFORT_LEVELS.filter((level) => says('effort', level, 'supported'))
    : [];
  if (levels.length > 0) {
    return { kind: 'levels', levels };
  }
  const ceiling = readPath(info, ['max_tokens']);
  if (
    says('thinking', 'types', 'enabled', 'supported') &&
    typeof ceiling === 'number' &&
    Number.isSafeInteger(ceiling) &&
    ceiling > 0
  ) {
    const budget = Math.min(MOST_BUDGET, Math.floor(Math.min(maxTokens, ceiling) / 2));
    if (budget >= LEAST_BUDGET) {
      return { kind: 'budget', budget };
    }
  }
  return { kind: 'none' };
}

/** The levels a person can choose for a model, from what the provider says about it. */
export function effortLevels(info: unknown, maxTokens = DEFAULT_MAX_TOKENS): readonly Effort[] {
  const plan = effortPlan(info, maxTokens);
  return plan.kind === 'levels' ? plan.levels : plan.kind === 'budget' ? ONLY_HIGH : [];
}

/**
 * Models that accept adaptive thinking but have thinking off unless a request
 * turns it on. Turning it on changes what a reply costs and how long it
 * takes, so until the person chooses a level, these keep the provider's default.
 * The list is closed: every later model has thinking on by default.
 */
const THINKING_OFF_BY_DEFAULT = [
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-4-6',
];

/** Reads one yes or no from an answer whose shape is not trusted. */
function adaptiveSupport(info: unknown): boolean | undefined {
  const value = readPath(info, ['capabilities', 'thinking', 'types', 'adaptive', 'supported']);
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * The address the Anthropic API is asked at, in its one written form: the
 * one given here, else Anthropic's own. The environment never decides it.
 * A client that makes requests is given this form, so what is compared and
 * kept is exactly what is used.
 *
 * @throws ModelConfigError when the address is one no request may be sent to.
 */
export function anthropicEndpoint(baseURL: string | undefined): string {
  return requestAddress(baseURL, ANTHROPIC_ADDRESS);
}

/** How many replies' decisions an adapter holds at once. */
const KEPT_DECISIONS = 64;

/** How one reply thinks, decided at its first request. */
interface Thinking {
  readonly adaptive: boolean;
  /** Whether it thinks adaptively without a level too. */
  readonly adaptiveAlone: boolean;
  readonly level?: Effort;
  readonly budget?: number;
}

/** Whether what the provider says about a model is missing, and may come later. */
function stillUnknown(answer: Described | undefined): boolean {
  return answer === undefined || ('error' in answer && PASSING_FAILURES.has(answer.error.kind));
}

/** Whether the provider said the model takes adaptive thinking. */
function answerAdaptive(answer: Described | undefined): boolean {
  return answer !== undefined && 'limits' in answer && answer.adaptiveThinking === true;
}

/** Creates a model that talks to the Anthropic Messages API. */
export function createAnthropicModel(options: AnthropicModelOptions): Model {
  const endpoint = anthropicEndpoint(options.baseURL);
  const client = apartFromEnvironment(
    () =>
      new Anthropic({
        apiKey: options.apiKey,
        // The SDK's own logging would go to standard output, which carries the protocol.
        logLevel: 'off',
        baseURL: endpoint,
        fetchOptions: REQUEST_OPTIONS,
        ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
      }),
  );
  const { model } = options;
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;

  const log = options.log ?? (() => undefined);
  const refused = options.refusedLevels ?? new RefusedLevels();
  const checkLevel = levelCheck(log);
  const checked = HISTORY_CHECKED.has(model);
  // Noted in a conversation once the API has confirmed a mismatch in it. The
  // API drops failing blocks for one request only, and the history is never
  // changed, so every later request of that conversation asks for the drop.
  // Without the note, each later message would fail once and be sent twice.
  const dropNote = `${ADAPTER}|${endpoint}|drop-mismatched`;

  const now = options.now ?? Date.now;
  const describeWaitMs = options.describeWaitMs ?? DESCRIBE_WAIT_MS;
  let described: Promise<Described> | undefined;
  /** The answer, once it has arrived. */
  let settled: Described | undefined;
  /** When the provider may be asked again: never, or from a time on. */
  let askAgain = 0;
  const offByDefault = THINKING_OFF_BY_DEFAULT.some((name) => isSameModel(name, model));
  /**
   * How the latest replies think, by the name of the reply. Held only while
   * a reply runs, so it is not written with the conversation: a reply does
   * not outlive the core, and a few are enough for several chats at once.
   */
  const decisions = new Map<string, Thinking>();

  /**
   * Asks the provider about the model: its limits and whether it accepts
   * adaptive thinking. An answer is kept for good. So is a failure that
   * asking again cannot change, such as an address without this question.
   * After a failure that can pass, the question waits a minute.
   */
  const describe = (): Promise<Described> => {
    if (described !== undefined && now() < askAgain) {
      return described;
    }
    askAgain = Infinity;
    settled = undefined;
    const asking = client.models
      .retrieve(model, {}, { timeout: LIMITS_TIMEOUT_MS, maxRetries: 0 })
      .then(
        // The limit and the thinking are read apart, so that a fault in one
        // does not cost the other.
        (info): Described => ({
          limits: checkedLimits({
            contextTokens: (info as { max_input_tokens?: unknown } | null)?.max_input_tokens,
          }),
          adaptiveThinking: adaptiveSupport(info),
          effort: effortPlan(info, maxTokens),
          levels: effortLevels(info, maxTokens),
        }),
        (failure: unknown): Described => {
          const error = toModelError(failure);
          if (PASSING_FAILURES.has(error.kind)) {
            askAgain = now() + DESCRIBE_RETRY_MS;
          }
          return { error };
        },
      )
      .then((answer) => {
        // Kept only if no later question has replaced this one.
        if (described === asking) {
          settled = answer;
        }
        return answer;
      });
    described = asking;
    return described;
  };

  /**
   * Whether requests ask for adaptive thinking with a readable summary.
   *
   * A model whose thinking is off by default keeps that default. For every
   * other model the provider's own yes or no decides. A request waits a short
   * while for it, and goes by the list when the provider is slow, cannot be
   * asked, or does not say.
   */
  const thinksAdaptively = (answer: Described | undefined): boolean => {
    if (offByDefault) {
      return false;
    }
    return answer !== undefined && 'limits' in answer && answer.adaptiveThinking !== undefined
      ? answer.adaptiveThinking
      : checked;
  };

  /**
   * The provider's answer about the model, waited for a short while: none
   * when the provider is slow or the request is off. With `whole` it is
   * waited for until the question itself ends.
   */
  const answerFor = async (signal: AbortSignal, whole: boolean): Promise<Described | undefined> => {
    // Nothing to wait for: the answer is here, or the request is already off.
    const asking = describe();
    if (settled !== undefined || signal.aborted) {
      return settled;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const waited = new Promise<undefined>((resolve) => {
        onAbort = (): void => {
          resolve(undefined);
        };
        timer = whole ? undefined : setTimeout(onAbort, describeWaitMs);
        signal.addEventListener('abort', onAbort);
      });
      return await Promise.race([asking, waited]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  };

  /**
   * The levels a request can carry by the provider's answer, without the
   * refused ones. While the answer is missing, a model known to take levels
   * is sent any of them, and one it does not have comes back refused.
   */
  const levelsOf = (answer: Described | undefined): readonly Effort[] =>
    refused.without(
      endpoint,
      model,
      answer !== undefined && 'limits' in answer
        ? answer.levels
        : checked && stillUnknown(answer)
          ? EFFORT_LEVELS
          : [],
    );

  /**
   * How a request thinks: adaptively or not, at which level, with which
   * budget. A reply keeps one way from its first request to its last:
   * every later request of the same reply takes what
   * the first took, even when the provider's answer about the model came in
   * between. Another reply decides anew, whatever its messages look like.
   */
  const decideThinking = async (request: ModelRequest): Promise<Thinking> => {
    const { reply } = request;
    const kept = reply === undefined ? undefined : decisions.get(reply);
    if (kept !== undefined) {
      return kept;
    }
    const own = request.effortIsOwn === true;
    // Whether a level the person chose is in use on a model this code does
    // not know hangs on the answer, and so does what the person is told.
    const answer = await answerFor(
      request.signal,
      request.effort !== undefined && !own && !checked,
    );
    const levels = levelsOf(answer);
    // The person's choice, as this model takes it: a level, or for High a budget.
    const chosen = own
      ? levels.find((one) => one === request.effort)
      : checkLevel(request.effort, levels);
    const plan = answer !== undefined && 'limits' in answer ? answer.effort : undefined;
    const level = plan === undefined || plan.kind === 'levels' ? chosen : undefined;
    const budget =
      plan?.kind === 'budget' && chosen !== undefined && !own ? plan.budget : undefined;
    const adaptiveAlone = thinksAdaptively(answer);
    const decided: Thinking = {
      // A level the person chose says how much to think, so the model is
      // asked to think wherever it takes that, also when its thinking is off
      // by default. A level of iCode's own leaves that as it is.
      adaptive: adaptiveAlone || (level !== undefined && !own && answerAdaptive(answer)),
      adaptiveAlone,
      ...(level === undefined ? {} : { level }),
      ...(budget === undefined ? {} : { budget }),
    };
    if (reply !== undefined) {
      decisions.set(reply, decided);
      // The oldest goes first: a Map keeps the order things were added in.
      for (const name of decisions.keys()) {
        if (decisions.size <= KEPT_DECISIONS) {
          break;
        }
        decisions.delete(name);
      }
    }
    return decided;
  };

  return {
    async effortLevels(): Promise<readonly Effort[] | undefined> {
      const answer = await describe();
      const levels = levelsOf(answer);
      // Of a model known to take levels, a failure that can pass says
      // nothing, and a chosen level is sent unless it was refused. Of another
      // one no level is sent until the provider has answered, so none is told of.
      return checked && stillUnknown(answer) && levels.length === EFFORT_LEVELS.length
        ? undefined
        : levels;
    },
    async limits(): Promise<ModelLimits> {
      const answer = await describe();
      if ('error' in answer) {
        throw answer.error;
      }
      return answer.limits;
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const offered = request.tools ?? [];
      // Refused before anything is sent: the API would reject it, and what
      // it says would be the provider's wording for a mistake of this code.
      const unpaired = unpairedTools(request.messages);
      if (unpaired !== undefined) {
        throw new Error(`the conversation cannot be sent: ${unpaired}`);
      }
      const decided = await decideThinking(request);
      const { adaptiveAlone, budget } = decided;
      let { adaptive, level } = decided;
      // Read through a function: the signal can change at any time, and a
      // plain check here would tell the compiler that it never does.
      const stopped = (): boolean => request.signal.aborted;
      if (stopped()) {
        return;
      }
      const messages = toAnthropicMessages(request.messages, endpoint);
      let servedBy: string | undefined;
      let rerouted = false;
      // As the API counts them: `input` leaves out what the cache served or
      // stored. After a fallback to another model these are the counts of the
      // attempt that wrote the returned reply, which is the one whose input
      // the next request continues from.
      const counted: Counted = { input: 0, output: 0, cacheRead: null, cacheWrite: null };
      let stopReason: Anthropic.Beta.BetaStopReason | null = null;
      /** The model that wrote each block, by its index in the reply. */
      const writer = new Map<number, string>();
      /** The thinking blocks that have started and not ended. */
      const thinking = new Set<number>();
      /** The tool requests of the reply being written, by the index of their block. */
      let calls = new Map<number, WrittenCall>();
      let reply: Anthropic.Beta.BetaMessage | undefined;
      let yielded = false;
      // After the API confirms that a replayed thinking block no longer matches
      // its conversation, the request is sent once more, asking the API to
      // drop the failing blocks. The stored history is never changed. A
      // request whose level is refused is sent once more without it.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const recover = checked && request.memory?.get(dropNote) === 'yes';
        // A second attempt writes its reply anew.
        calls = new Map();
        let written = 0;
        try {
          const events = client.beta.messages.stream(
            {
              model,
              max_tokens: maxTokens,
              // With the binding beta the API reports every thinking block it
              // dropped or let through despite a mismatch, also when it does
              // not answer with an error.
              betas: [
                FALLBACK_BETA,
                ...(checked ? [BINDING_BETA] : []),
                ...(budget !== undefined && !recover ? [INTERLEAVED_BETA] : []),
              ],
              fallbacks: 'default',
              // The API places the cache mark on the last block that can carry
              // one. A request only ever grows, so each one reads what the one
              // before it stored.
              ...(options.cache === false ? {} : { cache_control: { type: 'ephemeral' } }),
              ...(request.system === undefined || request.system === ''
                ? {}
                : { system: request.system }),
              ...(level === undefined ? {} : { output_config: { effort: level } }),
              ...(budget !== undefined && !recover
                ? { thinking: { type: 'enabled', budget_tokens: budget } }
                : adaptive || recover
                  ? {
                      thinking: {
                        type: 'adaptive',
                        display: 'summarized',
                        ...(recover
                          ? { block_binding: { prefix_mismatch_behavior: 'drop_block' } }
                          : {}),
                      },
                    }
                  : {}),
              // In the order given, which stays the same from request to
              // request: a changed list would undo the provider's cache.
              ...(offered.length === 0
                ? {}
                : {
                    tools: offered.map((tool) => ({
                      name: tool.name,
                      description: tool.description,
                      input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
                      // The input arrives as the model writes it, so that a long
                      // one shows how far it is. Without this the API holds it
                      // back whole. It is checked here once it is complete.
                      eager_input_streaming: true,
                    })),
                  }),
              messages,
            },
            { signal: request.signal },
          );
          for await (const event of events) {
            if (event.type === 'message_start') {
              servedBy = event.message.model;
              // After a fallback the API keeps a conversation on the other
              // model, so a later reply can start there without a marker.
              rerouted = !isSameModel(model, servedBy);
              counted.input = event.message.usage.input_tokens;
              counted.cacheRead = event.message.usage.cache_read_input_tokens ?? null;
              counted.cacheWrite = event.message.usage.cache_creation_input_tokens ?? null;
            } else if (event.type === 'content_block_start') {
              // The API switched to another model after a decline. From here on
              // that model writes the reply. There can be several switches.
              if (event.content_block.type === 'fallback') {
                servedBy = event.content_block.to.model;
                rerouted = true;
              }
              if (servedBy !== undefined) {
                writer.set(event.index, servedBy);
              }
              // Thinking the provider keeps unreadable is told too: it is
              // time the model spent thinking, with no summary to show.
              if (
                event.content_block.type === 'thinking' ||
                event.content_block.type === 'redacted_thinking'
              ) {
                thinking.add(event.index);
                yielded = true;
                yield { type: 'thinking', block: event.index, step: 'start' };
              }
              if (event.content_block.type === 'tool_use') {
                const call: WrittenCall = {
                  key: randomUUID(),
                  providerId: event.content_block.id,
                  name: event.content_block.name,
                  rawInput: '',
                  whole: false,
                  watch: new InputWatch(event.content_block.name),
                };
                calls.set(event.index, call);
                // More requests than are run at once are kept: each is a
                // block of the reply that must be answered when the reply
                // is sent again, and the loop runs only the first ones.
                // Far more than any model asks for: the reply is given up.
                if (calls.size > MAX_KEPT_TOOL_REQUESTS) {
                  events.abort();
                  throw new ModelError(
                    'unexpected',
                    'the reply asked for more tools at once than a reply may',
                  );
                }
                yielded = true;
                yield { type: 'tool', key: call.key, step: 'start', name: call.name };
              }
            } else if (event.type === 'content_block_delta') {
              if (event.delta.type === 'text_delta') {
                yielded = true;
                yield { type: 'text', text: event.delta.text };
              } else if (event.delta.type === 'input_json_delta') {
                const call = calls.get(event.index);
                // Kept as the model writes it. The requests of one reply
                // together may be as large as one input may be. Past that
                // the reply is given up: the stream is ended, so that no
                // copy of it grows further, and nothing of it is kept.
                if (call !== undefined) {
                  written += Buffer.byteLength(event.delta.partial_json);
                  if (written > MAX_TOOL_INPUT_BYTES) {
                    events.abort();
                    throw new ModelError(
                      'unexpected',
                      'the reply held tool input larger than a reply may',
                    );
                  }
                  call.rawInput += event.delta.partial_json;
                  // What the request works on, and how far its content is written.
                  const progress = call.watch.grown(call.rawInput);
                  if (progress !== undefined) {
                    yield {
                      type: 'tool',
                      key: call.key,
                      step: 'input',
                      name: call.name,
                      ...progress,
                    };
                  }
                }
              } else if (
                event.delta.type === 'thinking_delta' &&
                thinking.has(event.index) &&
                event.delta.thinking !== ''
              ) {
                // Only the readable summary. The signature arrives in its own
                // delta and is never passed on.
                yield {
                  type: 'thinking',
                  block: event.index,
                  step: 'text',
                  text: event.delta.thinking,
                };
              }
            } else if (event.type === 'content_block_stop') {
              if (thinking.delete(event.index)) {
                yield { type: 'thinking', block: event.index, step: 'end' };
              }
              const call = calls.get(event.index);
              if (call !== undefined) {
                call.whole = true;
                // The last of what its input tells, so the count of lines ends right.
                const progress = call.watch.whole(call.rawInput);
                if (progress !== undefined) {
                  yield {
                    type: 'tool',
                    key: call.key,
                    step: 'input',
                    name: call.name,
                    ...progress,
                  };
                }
                yield {
                  type: 'tool',
                  key: call.key,
                  step: 'end',
                  state: writtenRequest(call, offered).state,
                };
              }
            } else if (event.type === 'message_delta') {
              stopReason = event.delta.stop_reason;
              counted.output = event.usage.output_tokens;
              counted.input = event.usage.input_tokens ?? counted.input;
              counted.cacheRead = event.usage.cache_read_input_tokens ?? counted.cacheRead;
              counted.cacheWrite = event.usage.cache_creation_input_tokens ?? counted.cacheWrite;
            }
          }
          if (!request.signal.aborted) {
            reply = await events.finalMessage();
            logDroppedBlocks(reply, log);
          }
          break;
        } catch (error) {
          if (request.signal.aborted) {
            return;
          }
          if (
            !recover &&
            !yielded &&
            checked &&
            request.memory !== undefined &&
            error instanceof Anthropic.APIError &&
            error.status === 400 &&
            PREFIX_MISMATCH.test(error.message)
          ) {
            log(
              'a replayed thinking block no longer matched its conversation; from now on the API is asked to drop failing blocks',
            );
            request.memory.set(dropNote, 'yes');
            continue;
          }
          if (
            level !== undefined &&
            !yielded &&
            error instanceof Anthropic.APIError &&
            error.status === 400 &&
            EFFORT_REFUSED.test(error.message)
          ) {
            log(
              `the API refused the effort ${level} for this model; it is sent from now on without`,
            );
            refused.add(endpoint, model, [level]);
            level = undefined;
            // Thinking that only the level turned on goes with it.
            adaptive = adaptiveAlone;
            // The later requests of the reply go without it too.
            if (request.reply !== undefined) {
              decisions.set(request.reply, { adaptive, adaptiveAlone });
            }
            continue;
          }
          throw toModelError(error);
        }
      }
      // A cancelled stream can also end without an error.
      if (request.signal.aborted) {
        return;
      }
      const usage = toUsage(counted);
      // A request that was begun and never ended is told as ended now, cut off.
      for (const call of calls.values()) {
        if (!call.whole) {
          yield { type: 'tool', key: call.key, step: 'end', state: 'incomplete' };
        }
      }
      yield {
        type: 'end',
        reason: toStopReason(stopReason, offered.length > 0),
        ...(usage === undefined ? {} : { usage }),
        ...(servedBy === undefined ? {} : { model: servedBy }),
        ...(rerouted ? { rerouted } : {}),
        ...(reply === undefined
          ? {}
          : { parts: toParts(reply.content, endpoint, writer, calls, offered) }),
      };
    },
  };
}

/**
 * Whether the model that answered is surely the one asked for: the same
 * name, or that name followed by a date of eight digits, which is how the
 * API names the dated form of a model asked for without a date. Any other
 * difference counts as another model, because a longer name can be a later
 * version.
 */
function isSameModel(asked: string, served: string): boolean {
  if (served === asked) {
    return true;
  }
  return served.startsWith(`${asked}-`) && /^\d{8}$/.test(served.slice(asked.length + 1));
}

/** Token counts as the API reports them while a reply streams. */
interface Counted {
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

/**
 * This API counts cached input apart from the rest, so the whole input of a
 * request is the sum of the three. Each is checked before it is added, so a
 * wrong number cannot hide in a sum that looks right. A cache count the API
 * did not report is left out.
 */
function toUsage(counted: Counted): ModelUsage | undefined {
  const parts: unknown[] = [counted.input, counted.cacheRead ?? 0, counted.cacheWrite ?? 0];
  if (!parts.every(isCount)) {
    return undefined;
  }
  return checkedUsage({
    inputTokens: parts.reduce((sum, part) => sum + part, 0),
    outputTokens: counted.output,
    cacheReadTokens: counted.cacheRead,
    cacheWriteTokens: counted.cacheWrite,
  });
}

/** A tool request as it arrives, piece by piece. */
interface WrittenCall {
  readonly key: string;
  readonly providerId: string;
  readonly name: string;
  rawInput: string;
  /** Whether the model finished writing it. */
  whole: boolean;
  /** Says when its growing input has something new to tell. */
  readonly watch: InputWatch;
}

/** A tool request as far as it was written. */
function writtenRequest(call: WrittenCall, offered: readonly ToolDefinition[]): ToolRequest {
  const { key, providerId, name, rawInput } = call;
  if (!call.whole) {
    return incompleteToolRequest({ key, providerId, name, rawInput });
  }
  return completedToolRequest({ key, providerId, name, rawInput }, offered);
}

/** What the API takes as the id of a tool request. */
const TOOL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Gives every tool request of a conversation an id of its own towards this
 * API. A request keeps the id its provider gave it when that has the form
 * this API takes and no other request has it. Otherwise it gets one made
 * from a digest of its key, which two different keys do not share.
 */
function toolIds(): (request: ToolRequest) => string {
  const used = new Set<string>();
  return (request) => {
    const own = request.providerId;
    let id = own !== undefined && TOOL_ID.test(own) && !used.has(own) ? own : undefined;
    for (let attempt = 0; id === undefined; attempt += 1) {
      const made = `icode_${createHash('sha256')
        .update(`${String(attempt)}\n${request.key}`)
        .digest('hex')
        .slice(0, 32)}`;
      id = used.has(made) ? undefined : made;
    }
    used.add(id);
    return id;
  };
}

/**
 * The parts of a reply, in order, each block kept exactly as received with the
 * model that wrote it. Two kinds of block could never be sent back, so they
 * are not kept: a thinking block without its signature, which was cut off
 * before it was finished, and a text block with nothing but white space,
 * which the API rejects in a request.
 */
function toParts(
  blocks: readonly Anthropic.Beta.BetaContentBlock[],
  endpoint: string,
  writer: ReadonlyMap<number, string>,
  calls: ReadonlyMap<number, WrittenCall> = new Map(),
  offered: readonly ToolDefinition[] = [],
): MessagePart[] {
  const parts: MessagePart[] = [];
  // After a switch to another model, what the first model asked for is not
  // acted on: only the requests after the last switch are requests.
  const lastSwitch = blocks.findLastIndex((block) => block.type === 'fallback');
  blocks.forEach((block, index) => {
    if (block.type === 'thinking' && block.signature === '') {
      return;
    }
    if (block.type === 'text' && block.text.trim() === '') {
      return;
    }
    const source = { adapter: ADAPTER, endpoint, model: writer.get(index), block };
    const call = calls.get(index);
    if (block.type === 'tool_use' && call !== undefined && index > lastSwitch) {
      parts.push({ kind: 'tool-request', request: writtenRequest(call, offered), source });
      return;
    }
    parts.push(
      block.type === 'text'
        ? { kind: 'text', text: block.text, source }
        : { kind: 'provider', source },
    );
  });
  return parts;
}

/**
 * The history as the Messages API takes it. A user message is its text. A
 * reply is its kept blocks, unchanged, when they came from this adapter at
 * this address; text from anywhere else goes as plain text, and other
 * providers' blocks are left out.
 */
function toAnthropicMessages(
  messages: readonly ChatMessage[],
  endpoint: string,
): Anthropic.Beta.BetaMessageParam[] {
  /** The id each tool request has in this request, by its key. */
  const ids = new Map<string, string>();
  const made = toolIds();
  const own = new Set<string>();
  return messages.map((message) => {
    if (message.role === 'user') {
      const results = message.parts.flatMap((part) =>
        part.kind === 'tool-result' ? [part.result] : [],
      );
      if (results.length === 0) {
        return { role: 'user', content: messageText(message) };
      }
      const text = messageText(message);
      // The results first, each naming its request, and then what the
      // person wrote, as the API asks.
      return {
        role: 'user',
        content: [
          ...results.map((result) => ({
            type: 'tool_result' as const,
            tool_use_id: ids.get(result.requestKey) ?? '',
            content: result.content,
            ...(result.failed ? { is_error: true } : {}),
          })),
          ...(text === '' ? [] : [{ type: 'text' as const, text }]),
        ],
      };
    }
    const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const part of message.parts) {
      const source = sourceOf(part);
      const mine = source?.adapter === ADAPTER && source.endpoint === endpoint;
      if (part.kind === 'tool-request') {
        const id = mine ? (source.block as Anthropic.Beta.BetaToolUseBlock).id : made(part.request);
        // A block of this API goes back unchanged, so its id cannot be
        // altered. Two with one id cannot both be answered, and are refused.
        if (mine) {
          if (own.has(id)) {
            throw new Error('the conversation cannot be sent: two tool requests have one id');
          }
          own.add(id);
        }
        ids.set(part.request.key, id);
        blocks.push(
          mine
            ? (source.block as Anthropic.Beta.BetaContentBlockParam)
            : {
                type: 'tool_use',
                id,
                name: part.request.name,
                // What another provider's model wrote badly has no input
                // this API would take. Its result says what was wrong.
                input: part.request.state === 'valid' ? part.request.input : {},
              },
        );
      } else if (mine) {
        blocks.push(source.block as Anthropic.Beta.BetaContentBlockParam);
      } else if (part.kind === 'text') {
        blocks.push({ type: 'text', text: part.text });
      }
    }
    return { role: 'assistant', content: echoAfterFallback(blocks) };
  });
}

/** Block kinds that go back from before a fallback marker. */
const KEPT_BEFORE_FALLBACK = new Set(['text', 'fallback']);

/** The results of server tool calls that this code knows. */
const SERVER_TOOL_RESULTS = new Set([
  'web_search_tool_result',
  'web_fetch_tool_result',
  'advisor_tool_result',
  'code_execution_tool_result',
  'bash_code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
]);

/**
 * Applies the provider's rule for sending back a reply in which another model
 * took over: before the last fallback marker, only text, the markers, and
 * server tool calls with their results go back; thinking, tool calls,
 * connector text, unpaired server tool calls and unknown kinds are left out.
 * The marker stays where it was. Everything after it goes back unchanged.
 * This shapes what is sent each time, the same way, and never the history.
 */
export function echoAfterFallback(
  blocks: readonly Anthropic.Beta.BetaContentBlockParam[],
): Anthropic.Beta.BetaContentBlockParam[] {
  const boundary = blocks.map((block) => block.type).lastIndexOf('fallback');
  if (boundary === -1) {
    return [...blocks];
  }
  // A server tool call and its result go back only as a pair.
  const head = blocks.slice(0, boundary);
  const called = new Set<string>();
  const answered = new Set<string>();
  for (const block of head) {
    if (block.type === 'server_tool_use') {
      called.add(block.id);
    } else if (SERVER_TOOL_RESULTS.has(block.type) && 'tool_use_id' in block) {
      answered.add(block.tool_use_id);
    }
  }
  const before = head.filter((block) => {
    if (KEPT_BEFORE_FALLBACK.has(block.type)) {
      return true;
    }
    if (block.type === 'server_tool_use') {
      return answered.has(block.id);
    }
    return (
      SERVER_TOOL_RESULTS.has(block.type) && 'tool_use_id' in block && called.has(block.tool_use_id)
    );
  });
  return [...before, ...blocks.slice(boundary)];
}

/** Logs the blocks the API reports it dropped. Only their place and reason, never content. */
function logDroppedBlocks(reply: Anthropic.Beta.BetaMessage, log: (text: string) => void): void {
  const reported: unknown = (reply as { input_transformations?: unknown }).input_transformations;
  if (!Array.isArray(reported)) {
    return;
  }
  for (const entry of reported as { type?: unknown; reason?: unknown; path?: unknown }[]) {
    // Only values of the expected plain shape are written; anything else is named as unknown.
    const type = plain(entry.type, /^[a-z_]{1,60}$/);
    const reason = plain(entry.reason, /^[a-z_]{1,60}$/);
    const path = plain(entry.path, /^[a-z0-9_.]{1,80}$/);
    log(`the API reports a thinking block of the history: ${type} (${reason}) at ${path}`);
  }
}

function toStopReason(
  reason: Anthropic.Beta.BetaStopReason | null,
  offered: boolean,
): ModelStopReason {
  // A reply waits for tools only when tools were offered.
  if (reason === 'tool_use' && offered) {
    return 'tool_use';
  }
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    case 'tool_use':
    case 'pause_turn':
    case 'compaction':
    case null:
    default:
      // No tools were offered, or no context management is requested, so
      // these cannot be a normal end of a reply. A value this code does not know is treated the
      // same way.
      // The reason is the server's text and is left out of the message.
      throw new ModelError('unexpected', 'the reply ended with an unexpected stop reason');
  }
}

/** Error types the API names in a response body or in an error event of a stream. */
const KIND_BY_ERROR_TYPE: ReadonlyMap<string, ModelErrorKind> = new Map([
  ['authentication_error', 'authentication'],
  ['permission_error', 'permission'],
  ['billing_error', 'permission'],
  ['not_found_error', 'not_found'],
  ['invalid_request_error', 'invalid_request'],
  ['request_too_large', 'invalid_request'],
  ['rate_limit_error', 'rate_limit'],
  ['overloaded_error', 'overloaded'],
  ['api_error', 'overloaded'],
  ['timeout_error', 'connection'],
]);

/** A value from outside, if it is text of the expected plain shape, else `unknown`. */
function plain(value: unknown, shape: RegExp): string {
  return typeof value === 'string' && shape.test(value) ? value : 'unknown';
}

/**
 * Turns a failure into a ModelError. The kind comes from the error type the
 * API named when there is one, because an error inside an open stream has no
 * HTTP status, and from the status otherwise.
 *
 * The message is written here from the status, the error type and the request
 * id, and never from the provider's own text. A request carries replies with
 * private provider blocks, and a provider or the SDK may echo part of a
 * request or a reply in an error. The message is written to the log. The
 * request id finds the full error in the provider's console.
 */
function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) {
    return error;
  }
  // The connection classes extend APIError, so they are checked before it.
  if (error instanceof Anthropic.APIConnectionError) {
    return new ModelError('connection', 'the API could not be reached');
  }
  if (error instanceof Anthropic.APIError) {
    const rawStatus: unknown = error.status;
    const status = typeof rawStatus === 'number' ? rawStatus : undefined;
    const rawType: unknown = error.type;
    const named = typeof rawType === 'string' ? KIND_BY_ERROR_TYPE.get(rawType) : undefined;
    const tooLong =
      status === 400 && rawType === 'invalid_request_error' && TOO_LONG.test(error.message);
    const kind = tooLong
      ? 'context_overflow'
      : (named ?? (status === undefined ? 'unexpected' : kindForStatus(status)));
    const type = plain(rawType, /^[a-z_]{1,60}$/);
    const requestId = plain(error.requestID, /^[A-Za-z0-9_-]{1,80}$/);
    return new ModelError(
      kind,
      `the API answered with status ${status === undefined ? 'unknown' : String(status)}, error type ${type}, request id ${requestId}`,
      status,
    );
  }
  return new ModelError('unexpected', 'the reply could not be read');
}
