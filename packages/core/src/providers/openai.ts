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
} from './model.js';
import {
  OPENAI_ADDRESS,
  REQUEST_OPTIONS,
  apartFromEnvironment,
  requestAddress,
} from './endpoint.js';
import { listModels } from './modelList.js';
import { REFUSED_WITH_REASONING, isRefusal, refusalOf, toModelError } from './openaiErrors.js';
import {
  ACCOUNT_SECRET,
  ADAPTER,
  ListedContent,
  MAX_REPLAY_BYTES,
  type Replay,
  ReplayError,
  accountOf,
  carriesReplay,
  joinExtra,
  textOf,
  toChatMessages,
} from './openaiMessages.js';
import {
  MAX_ID_LENGTH,
  MAX_NAME_LENGTH,
  type WrittenCall,
  pieces,
  writtenRequest,
} from './openaiToolCalls.js';
import { InputWatch } from './toolInputProgress.js';
import { randomUUID } from 'node:crypto';
import { MAX_TOOL_INPUT_BYTES, MAX_TOOL_REQUESTS, unpairedTools } from '../tools/tools.js';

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
              // One more than are run at once is kept, so that too many are
              // seen as too many. Any further one is not kept at all.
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
