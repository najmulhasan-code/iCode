import OpenAI from 'openai';
import { RefusedLevels, ToldLevels, levelCheck } from './effort.js';
import {
  type Effort,
  type MessagePart,
  type Model,
  ModelError,
  type ModelErrorKind,
  type ModelEvent,
  type ModelRequest,
  type ModelStopReason,
  type ModelUsage,
  checkedUsage,
  messageText,
} from './model.js';
import {
  OPENAI_ADDRESS,
  REQUEST_OPTIONS,
  apartFromEnvironment,
  requestAddress,
} from './endpoint.js';
import { kindForStatus, redact } from './modelErrors.js';
import { listModels } from './modelList.js';
import { InputWatch } from './toolInputProgress.js';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  MAX_TOOL_INPUT_BYTES,
  MAX_TOOL_REQUESTS,
  type ToolDefinition,
  type ToolRequest,
  completedToolRequest,
  incompleteToolRequest,
  unpairedTools,
} from './tools.js';

export interface OpenAICompatibleModelOptions {
  readonly apiKey: string;
  /** Model id, as the server names it. Providers share no common names, so there is no default. */
  readonly model: string;
  /** Address of the server. Defaults to the OpenAI API. */
  readonly baseURL?: string;
  /** How often a failed request is retried. The SDK's default is two. */
  readonly maxRetries?: number;
  /** In place of the network, for tests. */
  readonly fetch?: typeof fetch;
  /**
   * Whether to ask the server for token counts in the stream. On by default.
   * Turn it off for a server that rejects the `stream_options` field.
   */
  readonly reportUsage?: boolean;
  /** Writes a line to the core's log. Never given content from a reply. */
  readonly log?: (text: string) => void;
  /** The levels refused so far, shared with the other models and the list of models. */
  readonly refusedLevels?: RefusedLevels;
  /** What services said of the levels of their models, shared with the list of models. */
  readonly toldLevels?: ToldLevels;
  /**
   * Names the account of the key in what a reply keeps. The same one after a
   * restart lets a saved chat go on with its reasoning. Without it, reasoning
   * goes back only until the core ends.
   */
  readonly accountSecret?: string;
  /** The time in milliseconds, for tests. */
  readonly now?: () => number;
}

/** How long the levels of the model are waited for. */
const LEVELS_TIMEOUT_MS = 10_000;
/** How long after a failure they are asked for again. */
const LEVELS_RETRY_MS = 60_000;
/** The most replies whose level is held at once. */
const KEPT_DECISIONS = 64;

/** Waits for some work, or until the signal is aborted. */
async function endedOr(signal: AbortSignal, work: Promise<void>): Promise<void> {
  let end = (): void => undefined;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  signal.addEventListener('abort', end);
  if (signal.aborted) {
    end();
  }
  await Promise.race([work, ended]);
  signal.removeEventListener('abort', end);
}

/**
 * Creates a model that talks to any server with an OpenAI-compatible Chat
 * Completions API: OpenAI itself, other hosted providers, or a local server.
 */
export function createOpenAICompatibleModel(options: OpenAICompatibleModelOptions): Model {
  // Always stated, so that the environment never decides where the key goes.
  const baseURL = requestAddress(options.baseURL, OPENAI_ADDRESS);
  const client = apartFromEnvironment(
    () =>
      new OpenAI({
        apiKey: options.apiKey,
        // No account is named but the one the key itself belongs to.
        organization: null,
        project: null,
        // The SDK's own logging would go to standard output, which carries the protocol.
        logLevel: 'off',
        baseURL,
        fetchOptions: REQUEST_OPTIONS,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
      }),
  );

  const log = options.log ?? (() => undefined);
  const refusedLevels = options.refusedLevels ?? new RefusedLevels();
  const toldLevels = options.toldLevels ?? new ToldLevels();
  const now = options.now ?? Date.now;
  const list = () => toldLevels.of(baseURL, options.apiKey);
  /** The levels the server says the model has. Without its word there are none. */
  const levels = (): readonly Effort[] =>
    refusedLevels.without(baseURL, options.model, list()?.get(options.model)?.levels ?? []);
  let asking: Promise<void> | undefined;
  /** When the server may be asked again: never, or from a time on. */
  let askAgain = 0;
  /** Reads what the server says of its models, unless a list was read already. */
  const learn = (): Promise<void> => {
    if (list() !== undefined) {
      return Promise.resolve();
    }
    if (asking === undefined || now() >= askAgain) {
      askAgain = Infinity;
      asking = listModels(
        { provider: 'openai-compatible', apiKey: options.apiKey, baseUrl: baseURL },
        {
          timeoutMs: LEVELS_TIMEOUT_MS,
          toldLevels,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        },
      )
        .catch(() => undefined)
        .then(() => {
          if (list() === undefined) {
            askAgain = now() + LEVELS_RETRY_MS;
          }
        });
    }
    return asking;
  };
  /**
   * The level of the latest replies, by the name of the reply. A reply keeps
   * the one it began with, also when the server names its levels only later:
   * the person is told of the level of a reply once.
   */
  const decisions = new Map<string, Effort | undefined>();
  const decideLevel = async ({
    effort,
    effortIsOwn,
    reply,
    signal,
  }: ModelRequest): Promise<Effort | undefined> => {
    // Thinking is off by default on some models, and nothing here tells which.
    if (effort === undefined || effortIsOwn === true) {
      return undefined;
    }
    if (reply !== undefined && decisions.has(reply)) {
      const level = decisions.get(reply);
      return level !== undefined && levels().includes(level) ? level : undefined;
    }
    await endedOr(signal, learn());
    if (signal.aborted) {
      return undefined;
    }
    const level = checkLevel(effort, levels());
    if (reply !== undefined) {
      decisions.set(reply, level);
      for (const oldest of decisions.keys()) {
        if (decisions.size <= KEPT_DECISIONS) {
          break;
        }
        decisions.delete(oldest);
      }
    }
    return level;
  };
  const checkLevel = levelCheck(log);
  /** Set once the server refused reasoning sent back, and answered without. */
  let refusesReplay = false;
  const account = accountOf(options.apiKey, options.accountSecret ?? ACCOUNT_SECRET);
  /** What a reply keeps to send back, as a part of its message. */
  const partOf = (block: Replay): Extract<MessagePart, { kind: 'provider' }> => ({
    kind: 'provider',
    source: { adapter: ADAPTER, endpoint: baseURL, model: options.model, block },
  });

  return {
    async effortLevels(): Promise<readonly Effort[]> {
      await learn();
      return levels();
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const offered = request.tools ?? [];
      // Refused before anything is sent: the server would reject it, and
      // what it says would be its wording for a mistake of this code.
      const unpaired = unpairedTools(request.messages);
      if (unpaired !== undefined) {
        throw new Error(`the conversation cannot be sent: ${unpaired}`);
      }
      /** The tool requests of the reply being written, by the index the server gives them. */
      const calls = new Map<number, WrittenCall>();
      /** The request that was begun last. */
      let newest: WrittenCall | undefined;
      let written = '';
      let servedBy: string | undefined;
      let usage: ModelUsage | undefined;
      let finishReason: string | undefined;
      let refused = false;
      /** What the reply carries to send back, and its size so far. */
      let reasoningContent: string | undefined;
      let reasoningText = '';
      const listed = new ListedContent();
      const details: unknown[] = [];
      const extras = new Map<number, unknown>();
      let replayBytes = 0;
      const count = (bytes: number): void => {
        replayBytes += bytes;
        if (replayBytes > MAX_REPLAY_BYTES) {
          throw new ReplayError(
            'unexpected',
            "the model's reasoning is larger than iCode keeps (1 MiB), so nothing of the reply was run",
          );
        }
      };
      const history = toChatMessages(
        request.messages,
        refusesReplay ? undefined : { endpoint: baseURL, model: options.model, account },
      );
      // Whether the request being sent carries reasoning back.
      let sendsReplay = history.some(carriesReplay);
      try {
        const send = (level: Effort | undefined, messages: typeof history) =>
          client.chat.completions.create(
            {
              model: options.model,
              // This API takes text and tool calls; provider blocks from another
              // adapter are left out.
              messages: [
                // The standing instructions come first, as this API takes them.
                ...(request.system === undefined || request.system === ''
                  ? []
                  : [{ role: 'system' as const, content: request.system }]),
                ...messages,
              ],
              // In the order given, which stays the same from request to request.
              ...(offered.length === 0
                ? {}
                : {
                    tools: offered.map((tool) => ({
                      type: 'function' as const,
                      function: {
                        name: tool.name,
                        description: tool.description,
                        parameters: tool.inputSchema,
                      },
                    })),
                  }),
              stream: true,
              // Without this the token counts are left out of a streamed reply.
              ...(options.reportUsage === false ? {} : { stream_options: { include_usage: true } }),
              // In the field the server names. With none, the model's own default holds.
              ...(level === undefined
                ? {}
                : list()?.get(options.model)?.nested === true
                  ? { reasoning: { effort: level } }
                  : { reasoning_effort: level }),
            },
            { signal: request.signal },
          );
        let level = await decideLevel(request);
        let messages = history;
        let droppedLevel: Effort | undefined;
        let droppedReplay = false;
        /** Why the request was refused that carried the reasoning and no level. */
        let refusedWith: ModelErrorKind | undefined;
        let chunks: Awaited<ReturnType<typeof send>> | undefined;
        while (chunks === undefined) {
          try {
            chunks = await send(level, messages);
          } catch (error) {
            // Servers say in their own ways that they do not take a field, so
            // a refused request is sent once more without the level, then without
            // the reasoning. Only when one is answered was that the cause.
            if (!isRefusal(error) || request.signal.aborted) {
              throw error;
            }
            const failure = refusalOf(error, options.apiKey, messages);
            // Neither makes a request that is too long fit. The turn is told,
            // so that it can make the chat shorter.
            if (failure.kind === 'context_overflow') {
              throw sendsReplay
                ? new ModelError(failure.kind, REFUSED_WITH_REASONING, failure.status)
                : failure;
            }
            if (level === undefined && !sendsReplay) {
              // Without its reasoning a chat can be refused for that alone,
              // so why the whole one was refused is what counts.
              throw refusedWith === undefined || refusedWith === failure.kind
                ? failure
                : new ModelError(refusedWith, REFUSED_WITH_REASONING, failure.status);
            }
            if (level !== undefined) {
              droppedLevel = level;
              level = undefined;
            } else {
              messages = toChatMessages(request.messages, undefined);
              sendsReplay = false;
              droppedReplay = true;
              refusedWith = failure.kind;
            }
          }
        }
        // With both left out, the level is not known to have been the cause.
        if (droppedLevel !== undefined && !droppedReplay) {
          refusedLevels.add(baseURL, options.model, [droppedLevel]);
          log(
            `the server refused the effort ${droppedLevel} for this model; it is sent from now on without`,
          );
        }
        if (droppedReplay) {
          refusesReplay = true;
          log("the server refused the model's reasoning sent back; it is sent from now on without");
        }
        for await (const chunk of chunks) {
          // Servers differ in what they leave out, so every field is read defensively.
          const loose = chunk as LooseChunk;
          if (typeof loose.model === 'string' && loose.model !== '') {
            servedBy = loose.model;
          }
          if (loose.usage) {
            // This API counts cached input inside the prompt tokens already.
            // A count the server left out stays unknown; it is never set to zero.
            const details = loose.usage.prompt_tokens_details;
            usage = checkedUsage({
              inputTokens: loose.usage.prompt_tokens,
              outputTokens: loose.usage.completion_tokens,
              cacheReadTokens: details?.cached_tokens,
              cacheWriteTokens: details?.cache_write_tokens,
            });
          }
          const choice = loose.choices?.[0];
          if (!choice) {
            continue;
          }
          // Kept as it came, to go back to this server with this key. It is
          // read before the text of the same chunk, so that a reply stopped
          // at that text has it.
          const said = choice.delta;
          if (typeof said?.reasoning_content === 'string') {
            if (reasoningContent === undefined) {
              // A stopped reply is an earlier turn like any other, and a
              // server that needs this field needs it of each, also empty.
              yield {
                type: 'kept',
                part: () => partOf({ account, reasoning_content: reasoningContent ?? '' }),
              };
            }
            count(Buffer.byteLength(said.reasoning_content));
            reasoningContent = (reasoningContent ?? '') + said.reasoning_content;
          }
          if (typeof said?.reasoning === 'string' && said.reasoning !== '') {
            count(Buffer.byteLength(said.reasoning));
            reasoningText += said.reasoning;
          }
          if (Array.isArray(said?.reasoning_details)) {
            for (const item of said.reasoning_details as unknown[]) {
              count(Buffer.byteLength(JSON.stringify(item)));
              details.push(item);
            }
          }
          // Some servers write a list while the model thinks, and a string after.
          const content = choice.delta?.content;
          for (const item of Array.isArray(content) ? (content as unknown[]) : [content]) {
            const text = textOf(item);
            if (text === undefined) {
              count(listed.add(item));
            } else if (text !== '') {
              written += text;
              listed.addText(text);
              yield { type: 'text', text };
            }
          }
          // The pieces of several tool requests can arrive mixed, each
          // naming its request by an index.
          for (const piece of pieces(choice.delta?.tool_calls)) {
            let call = calls.get(piece.index);
            if (call === undefined) {
              // One more than are run at once is kept, so that the model is told
              // are seen as too many. Any further one is not kept at all.
              if (calls.size > MAX_TOOL_REQUESTS) {
                continue;
              }
              // Servers write one request after the other: with a new one, the
              // one before is taken as written, and the last of what its input
              // tells is told now, not only at the end of the reply.
              const before = newest?.watch?.whole(newest.rawInput);
              if (newest !== undefined && before !== undefined) {
                yield {
                  type: 'tool',
                  key: newest.key,
                  step: 'input',
                  name: newest.name,
                  ...before,
                };
              }
              call = { key: randomUUID(), name: '', rawInput: '', bytes: 0, started: false };
              calls.set(piece.index, call);
              newest = call;
            }
            // An id or a name longer than any real one is not kept: what
            // a server sends without end must not be held without end.
            if (piece.id !== undefined && piece.id.length <= MAX_ID_LENGTH) {
              call.providerId ??= piece.id;
            }
            if (piece.name !== undefined && call.name.length <= MAX_NAME_LENGTH) {
              // One character more than a name may have is kept, so that a
              // name that is too long is seen as one that was not offered.
              call.name = (call.name + piece.name).slice(0, MAX_NAME_LENGTH + 1);
            }
            if (piece.extra !== undefined) {
              count(Buffer.byteLength(JSON.stringify(piece.extra)));
              extras.set(piece.index, joinExtra(extras.get(piece.index), piece.extra));
            }
            if (piece.arguments !== undefined) {
              call.bytes += Buffer.byteLength(piece.arguments);
              if (call.bytes <= MAX_TOOL_INPUT_BYTES) {
                call.rawInput += piece.arguments;
              }
            }
            // Told once its name is known. Servers send the name whole.
            if (!call.started && call.name !== '') {
              call.started = true;
              call.watch = new InputWatch(call.name);
              yield { type: 'tool', key: call.key, step: 'start', name: call.name };
            }
            // What the request works on, and how far its content is written.
            const progress =
              piece.arguments === undefined ? undefined : call.watch?.grown(call.rawInput);
            if (progress !== undefined) {
              yield { type: 'tool', key: call.key, step: 'input', name: call.name, ...progress };
            }
          }
          // A refusal is written to its own field. It is shown like any other text.
          const refusal = choice.delta?.refusal;
          if (typeof refusal === 'string' && refusal !== '') {
            refused = true;
            // Kept with the text, in the order it came.
            written += refusal;
            listed.addText(refusal);
            yield { type: 'text', text: refusal };
          }
          if (typeof choice.finish_reason === 'string') {
            finishReason = choice.finish_reason;
          }
        }
      } catch (error) {
        if (request.signal.aborted) {
          return;
        }
        // A refusal of reasoning sent back was tried again without it, so
        // what a server said here quotes none of it.
        throw toModelError(error, options.apiKey);
      }
      // A cancelled stream can also end without an error.
      if (request.signal.aborted) {
        return;
      }
      const reason = refused ? 'refusal' : toStopReason(finishReason, offered.length > 0);
      // Only a reply that ended to wait for tools has written its requests
      // whole. After any other end they were cut off.
      const ordered = [...calls.entries()].sort(([one], [other]) => one - other);
      const callExtras = Object.fromEntries(
        ordered.flatMap(([index, call]) => {
          const extra = extras.get(index);
          return extra === undefined ? [] : [[call.key, extra]];
        }),
      );
      const content = listed.beyondText();
      const replay: Replay | undefined =
        content === undefined &&
        reasoningContent === undefined &&
        reasoningText === '' &&
        details.length === 0 &&
        Object.keys(callExtras).length === 0
          ? undefined
          : {
              account,
              ...(content === undefined ? {} : { content }),
              ...(reasoningContent === undefined ? {} : { reasoning_content: reasoningContent }),
              ...(reasoningText === '' ? {} : { reasoning: reasoningText }),
              ...(details.length === 0 ? {} : { reasoning_details: details }),
              ...(Object.keys(callExtras).length === 0 ? {} : { callExtras }),
            };
      const kept: MessagePart[] = replay === undefined ? [] : [partOf(replay)];
      const requests = ordered.map(([, call]) =>
        writtenRequest(call, reason === 'tool_use', offered),
      );
      for (const [place, [, call]] of ordered.entries()) {
        // A request whose name never came is told now, with no name.
        if (!call.started) {
          yield { type: 'tool', key: call.key, step: 'start', name: call.name };
        }
        // The last of what its input tells, so the count of lines ends right.
        const progress = call.watch?.whole(call.rawInput);
        if (progress !== undefined) {
          yield { type: 'tool', key: call.key, step: 'input', name: call.name, ...progress };
        }
        yield {
          type: 'tool',
          key: call.key,
          step: 'end',
          state: requests[place]?.state ?? 'incomplete',
        };
      }
      yield {
        type: 'end',
        reason,
        ...(usage === undefined ? {} : { usage }),
        ...(servedBy === undefined ? {} : { model: servedBy }),
        // Without a tool request or reasoning to send back, the reply is
        // kept as the text it streamed.
        ...(requests.length === 0 && kept.length === 0
          ? {}
          : {
              parts: [
                ...kept,
                ...(written === '' ? [] : [{ kind: 'text' as const, text: written }]),
                ...requests.map((made) => ({ kind: 'tool-request' as const, request: made })),
              ],
            }),
      };
    },
  };
}

/** The name this adapter gives the blocks it keeps. */
const ADAPTER = 'openai-compatible';

/**
 * The most bytes of a reply's reasoning that are kept to send back. Real
 * replies stay far below it. Past it the reply fails before any tool runs:
 * a server that needs the reasoning back would refuse the next request.
 */
export const MAX_REPLAY_BYTES = 1024 * 1024;

/**
 * Used when the client gives no secret that lasts. It is made new each time
 * the core starts, so the reasoning in a saved chat is then not sent after a
 * restart, and a server that wants all of it back refuses to go on.
 */
const ACCOUNT_SECRET = randomBytes(32);

/**
 * Names the account a key belongs to without revealing the key: reasoning
 * kept with one key is never sent with another, even to the same server. The
 * secret is never saved in a chat, which alone cannot check a guessed key.
 */
function accountOf(apiKey: string, secret: string | Buffer): string {
  return createHmac('sha256', secret).update(apiKey).digest('hex').slice(0, 16);
}

/** Whether a message sent carries a model's earlier reasoning back. */
function carriesReplay(message: OpenAI.Chat.Completions.ChatCompletionMessageParam): boolean {
  return (
    (message.role === 'assistant' && Array.isArray(message.content)) ||
    'reasoning_content' in message ||
    'reasoning' in message ||
    'reasoning_details' in message ||
    ('tool_calls' in message && (message.tool_calls ?? []).some((call) => 'extra_content' in call))
  );
}

/**
 * What a reply carried beside its text and tool calls that the server
 * documents taking back in requests, each under its own name.
 */
interface Replay {
  readonly account: string;
  /** The whole content, when it was a list that held more than the answer. */
  readonly content?: readonly unknown[];
  readonly reasoning_content?: string;
  readonly reasoning?: string;
  readonly reasoning_details?: readonly unknown[];
  /** The `extra_content` of each tool call, by the call's key. */
  readonly callExtras?: Readonly<Record<string, unknown>>;
}

/** The answer in one item of a content, or in a content that is a plain string. */
function textOf(item: unknown): string | undefined {
  if (typeof item === 'string') {
    return item;
  }
  const { type, text } = (item ?? {}) as { type?: unknown; text?: unknown };
  return type === 'text' && typeof text === 'string' ? text : undefined;
}

/** One stretch of thinking in a content that is a list. */
interface ThinkingItem {
  readonly type: 'thinking';
  readonly thinking: unknown[];
  closed?: boolean;
  signature?: string;
}

/**
 * The content of a reply as the list it would be in one piece. It streams in
 * small pieces, and those of one text or one stretch of thinking are joined.
 */
class ListedContent {
  readonly #items: ({ type: 'text'; text: string } | ThinkingItem)[] = [];

  addText(text: string): void {
    const last = this.#items.at(-1);
    if (last?.type === 'text') {
      last.text += text;
    } else {
      this.#items.push({ type: 'text', text });
    }
  }

  /** Adds a piece of thinking, and says how many bytes it holds. Any other item is passed over. */
  add(item: unknown): number {
    const { type, thinking, closed, signature } = (item ?? {}) as Record<string, unknown>;
    if (type !== 'thinking' || !Array.isArray(thinking)) {
      return 0;
    }
    let last = this.#items.at(-1);
    // A signature is of the thinking before it, so what follows stands apart.
    if (last?.type !== 'thinking' || last.signature !== undefined) {
      last = { type: 'thinking', thinking: [] };
      this.#items.push(last);
    }
    let bytes = 0;
    for (const piece of thinking as unknown[]) {
      const text = textOf(piece);
      const before = last.thinking.at(-1) as { type?: unknown; text: string } | undefined;
      if (text === undefined) {
        last.thinking.push(piece);
        bytes += Buffer.byteLength(JSON.stringify(piece));
        continue;
      }
      if (before?.type === 'text') {
        before.text += text;
      } else {
        last.thinking.push({ type: 'text', text });
      }
      bytes += Buffer.byteLength(text);
    }
    if (typeof closed === 'boolean') {
      last.closed = closed;
    }
    if (typeof signature === 'string') {
      last.signature = signature;
      bytes += Buffer.byteLength(signature);
    }
    return bytes;
  }

  /** The list, when it holds more than the answer, which is kept as text already. */
  beyondText(): readonly unknown[] | undefined {
    return this.#items.some(({ type }) => type !== 'text') ? this.#items : undefined;
  }
}

/** A reply's own data that is too large, or does not fit together. */
class ReplayError extends ModelError {}

/**
 * Adds what a later piece of a call's extra content says to what came
 * before. Objects are joined name by name. A value that is set stays as it
 * is: the same value again is fine, another one is refused.
 */
function joinExtra(before: unknown, piece: unknown): unknown {
  if (before === undefined) {
    return piece;
  }
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (isObject(before) && isObject(piece)) {
    // Built from entries, so every name, `__proto__` too, stays a field.
    return Object.fromEntries([
      ...Object.entries(before).filter(([name]) => !Object.hasOwn(piece, name)),
      ...Object.entries(piece).map(([name, value]) => [
        name,
        joinExtra(Object.hasOwn(before, name) ? before[name] : undefined, value),
      ]),
    ]);
  }
  if (JSON.stringify(before) === JSON.stringify(piece)) {
    return before;
  }
  throw new ReplayError('unexpected', 'the server sent two different values for a tool call');
}

/** A stream chunk as a compatible server may really send it. */
interface LooseChunk {
  readonly model?: unknown;
  readonly usage?: {
    readonly prompt_tokens?: unknown;
    readonly completion_tokens?: unknown;
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: unknown;
      readonly cache_write_tokens?: unknown;
    } | null;
  } | null;
  readonly choices?: readonly (
    | {
        readonly delta?: {
          readonly content?: unknown;
          readonly refusal?: unknown;
          readonly tool_calls?: unknown;
          readonly reasoning_content?: unknown;
          readonly reasoning?: unknown;
          readonly reasoning_details?: unknown;
        } | null;
        readonly finish_reason?: unknown;
      }
    | undefined
  )[];
}

/** A tool request as it arrives, piece by piece. */
export interface WrittenCall {
  readonly key: string;
  providerId?: string | undefined;
  name: string;
  rawInput: string;
  /** The bytes of the whole input, also where it is longer than is kept. */
  bytes: number;
  /** Whether its start was told. */
  started: boolean;
  /** Says when its growing input has something new to tell, once its start was told. */
  watch?: InputWatch;
}

/** One piece of a tool request, as far as a server sent it in a usable form. */
interface CallPiece {
  readonly index: number;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: string;
  /** Data the server adds to the call, such as a signature of the model's thinking. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** The pieces of tool requests in one chunk. Anything of another shape is passed over. */
function pieces(value: unknown): CallPiece[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const found: CallPiece[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const {
      index,
      id,
      extra_content: extra,
    } = entry as {
      index?: unknown;
      id?: unknown;
      extra_content?: unknown;
    };
    const call = (entry as { function?: unknown }).function;
    const { name, arguments: input } = (typeof call === 'object' && call !== null ? call : {}) as {
      name?: unknown;
      arguments?: unknown;
    };
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
      continue;
    }
    found.push({
      index,
      ...(typeof id === 'string' && id !== '' ? { id } : {}),
      ...(typeof name === 'string' && name !== '' ? { name } : {}),
      ...(typeof input === 'string' ? { arguments: input } : {}),
      ...(typeof extra === 'object' && extra !== null && !Array.isArray(extra)
        ? { extra: extra as Record<string, unknown> }
        : {}),
    });
  }
  return found;
}

/** A tool request as far as it was written. */
export function writtenRequest(
  call: WrittenCall,
  whole: boolean,
  offered: readonly ToolDefinition[],
): ToolRequest {
  const base = {
    key: call.key,
    ...(call.providerId === undefined ? {} : { providerId: call.providerId }),
    name: call.name,
    rawInput: call.rawInput,
  };
  if (!whole) {
    return incompleteToolRequest(base);
  }
  if (call.bytes > MAX_TOOL_INPUT_BYTES) {
    return { ...base, state: 'invalid', problem: 'the input is larger than a tool input may be' };
  }
  return completedToolRequest(base, offered);
}

/** The most characters a tool name may have, and the most an id of a provider is kept with. */
export const MAX_NAME_LENGTH = 64;
export const MAX_ID_LENGTH = 256;

/** What servers of this format take as the id of a tool request. */
const TOOL_ID = /^[A-Za-z0-9_-]{1,40}$/;

/** What a failure of a tool begins with. This format has no way of its own to mark one. */
export const TOOL_FAILURE_MARK = 'ERROR: ';

/**
 * The ids the tool requests of one conversation are sent with: `idOf` gives
 * a request its id, and `ids` holds them by the key of the request. A
 * request keeps the id its provider gave it when that has the form these
 * servers take and no other request of the conversation has it; otherwise
 * it gets one made from a digest of its key.
 */
export function toolCallIds(): {
  readonly ids: ReadonlyMap<string, string>;
  readonly idOf: (request: ToolRequest) => string;
} {
  const ids = new Map<string, string>();
  const used = new Set<string>();
  const idOf = (request: ToolRequest): string => {
    const own = request.providerId;
    let id = own !== undefined && TOOL_ID.test(own) && !used.has(own) ? own : undefined;
    // Made from a digest of the key, which two different keys do not share.
    for (let attempt = 0; id === undefined; attempt += 1) {
      const made = `call_${createHash('sha256')
        .update(`${String(attempt)}\n${request.key}`)
        .digest('hex')
        .slice(0, 32)}`;
      id = used.has(made) ? undefined : made;
    }
    used.add(id);
    ids.set(request.key, id);
    return id;
  };
  return { ids, idOf };
}

/**
 * A request the server refused as it was asked: 400, or 422, which servers
 * that check every field use for one they do not know.
 */
function isRefusal(error: unknown): boolean {
  const status: unknown = error instanceof OpenAI.APIError ? error.status : undefined;
  return status === 400 || status === 422;
}

/** Said in place of the server's words, which can quote the reasoning it was sent. */
const REFUSED_WITH_REASONING = 'the server refused a request that carried reasoning back';

/** A refusal, as a failure that also tells a chat refused for the reasoning it lacks. */
function refusalOf(
  error: unknown,
  apiKey: string,
  messages: readonly OpenAI.Chat.Completions.ChatCompletionMessageParam[],
): ModelError {
  const failure = toModelError(error, apiKey);
  // The field is the server's own name for what it wants back.
  return failure.kind !== 'context_overflow' &&
    failure.message.includes('reasoning_content') &&
    messages.some((sent) => sent.role === 'assistant' && !('reasoning_content' in sent))
    ? new ModelError('missing_reasoning', failure.message, failure.status)
    : failure;
}

/**
 * The data a reply kept to send back, when it was kept by this adapter from
 * the same address and model with the same key. Anything else stays here.
 */
function replayOf(
  message: ModelRequest['messages'][number],
  to: { readonly endpoint: string; readonly model: string; readonly account: string },
): Replay | undefined {
  for (const part of message.parts) {
    if (
      part.kind === 'provider' &&
      part.source.adapter === ADAPTER &&
      part.source.endpoint === to.endpoint &&
      part.source.model === to.model
    ) {
      const block = part.source.block as Partial<Replay> | null;
      if (typeof block === 'object' && block !== null && block.account === to.account) {
        return block as Replay;
      }
    }
  }
  return undefined;
}

/**
 * The history as Chat Completions takes it. A reply with tool requests
 * carries them as tool calls. Each result is a message of its own with the
 * role `tool`, naming its request, and what the person wrote comes after.
 * Without `to`, no reasoning is sent back.
 */
function toChatMessages(
  messages: ModelRequest['messages'],
  to: { readonly endpoint: string; readonly model: string; readonly account: string } | undefined,
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const { ids, idOf } = toolCallIds();
  const sent: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];
  for (const message of messages) {
    const text = messageText(message);
    if (message.role === 'assistant') {
      const requests = message.parts.flatMap((part) =>
        part.kind === 'tool-request' ? [part.request] : [],
      );
      const replay = to === undefined ? undefined : replayOf(message, to);
      // Each under the name it came with: a server is sent back only what it sent.
      const reasoning = {
        ...(typeof replay?.reasoning_content === 'string'
          ? { reasoning_content: replay.reasoning_content }
          : {}),
        ...(typeof replay?.reasoning === 'string' ? { reasoning: replay.reasoning } : {}),
        ...(Array.isArray(replay?.reasoning_details)
          ? { reasoning_details: replay.reasoning_details }
          : {}),
      };
      // A list holds the text too, in its place among the thinking.
      const listed = Array.isArray(replay?.content)
        ? (replay.content as OpenAI.Chat.Completions.ChatCompletionContentPartText[])
        : undefined;
      const extraOf = (key: string): unknown => {
        const extras = replay?.callExtras;
        return typeof extras === 'object' && Object.hasOwn(extras, key) ? extras[key] : undefined;
      };
      sent.push(
        requests.length === 0
          ? { role: 'assistant', content: listed ?? text, ...reasoning }
          : {
              role: 'assistant',
              content: listed ?? (text === '' ? null : text),
              ...reasoning,
              tool_calls: requests.map((request) => {
                const extra = extraOf(request.key);
                return {
                  id: idOf(request),
                  type: 'function' as const,
                  function: {
                    name: request.name,
                    // What was written badly is no JSON a server would take.
                    // Its result says what was wrong.
                    arguments: request.state === 'valid' ? JSON.stringify(request.input) : '{}',
                  },
                  ...(extra === undefined ? {} : { extra_content: extra }),
                };
              }),
            },
      );
      continue;
    }
    for (const part of message.parts) {
      if (part.kind === 'tool-result') {
        sent.push({
          role: 'tool',
          tool_call_id: ids.get(part.result.requestKey) ?? '',
          content: part.result.failed
            ? `${TOOL_FAILURE_MARK}${part.result.content}`
            : part.result.content,
        });
      }
    }
    const results = message.parts.some((part) => part.kind === 'tool-result');
    if (!results || text !== '') {
      sent.push({ role: 'user', content: text });
    }
  }
  return sent;
}

function toStopReason(reason: string | undefined, offered: boolean): ModelStopReason {
  // A reply waits for tools only when tools were offered.
  if (reason === 'tool_calls' && offered) {
    return 'tool_use';
  }
  switch (reason) {
    case 'stop':
      return 'end';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case undefined:
      // A reply that was cut off must not be shown as complete.
      throw new ModelError('unexpected', 'the reply ended without a finish reason');
    default:
      // No tools were offered, so a tool call cannot be a normal end of a reply.
      // The reason is the server's text and is left out of the message.
      throw new ModelError('unexpected', 'the reply ended with an unexpected finish reason');
  }
}

/** Error codes that say more than the HTTP status they arrive with. */
export const KIND_BY_ERROR_CODE: ReadonlyMap<string, ModelErrorKind> = new Map([
  // Sent with status 429, and waiting does not help: the account has no credit.
  ['insufficient_quota', 'permission'],
  ['invalid_api_key', 'authentication'],
  ['context_length_exceeded', 'context_overflow'],
  // How a server on the person's own computer may name the same.
  ['exceed_context_size_error', 'context_overflow'],
  ['model_not_found', 'not_found'],
  ['rate_limit_exceeded', 'rate_limit'],
  ['server_error', 'overloaded'],
]);

export function toModelError(error: unknown, apiKey: string): ModelError {
  if (error instanceof ModelError) {
    return error;
  }
  const message = redact(error instanceof Error ? error.message : String(error), apiKey);
  // The connection classes extend APIError, so they are checked before it.
  if (error instanceof OpenAI.APIConnectionError) {
    return new ModelError('connection', message);
  }
  if (error instanceof OpenAI.APIError) {
    const rawStatus: unknown = error.status;
    const status = typeof rawStatus === 'number' ? rawStatus : undefined;
    // Some servers name a request that is too long by no code, only in words.
    const tooLong =
      status === 400 && /maximum context length|maximum model length of/.test(message);
    const named =
      KIND_BY_ERROR_CODE.get(error.code ?? '') ??
      KIND_BY_ERROR_CODE.get(error.type ?? '') ??
      (tooLong ? 'context_overflow' : undefined);
    const kind = named ?? (status === undefined ? 'unexpected' : kindForStatus(status));
    // What the server wrote, without the status the SDK puts before it.
    const body = (error.error as { message?: unknown } | null | undefined)?.message;
    const said = typeof body === 'string' ? redact(body, apiKey) : undefined;
    return new ModelError(kind, message, status, said);
  }
  return new ModelError('unexpected', message);
}
