import OpenAI from 'openai';
import { randomUUID } from 'node:crypto';
import {
  OPENAI_ADDRESS,
  REQUEST_OPTIONS,
  apartFromEnvironment,
  requestAddress,
} from './endpoint.js';
import { RefusedLevels, levelCheck, openaiLevels } from './effort.js';
import {
  type Effort,
  type MessagePart,
  type Model,
  ModelError,
  type ModelEvent,
  type ModelRequest,
  type ModelStopReason,
  type ModelUsage,
  type ProviderBlock,
  checkedUsage,
} from './model.js';
import { type Piece, imagePieces, onlyText, piecesOf } from '../images/pieces.js';
import { redact } from './modelErrors.js';
import { KIND_BY_ERROR_CODE, toModelError } from './openaiErrors.js';
import {
  MAX_ID_LENGTH,
  MAX_NAME_LENGTH,
  TOOL_FAILURE_MARK,
  type WrittenCall,
  toolCallIds,
  writtenRequest,
} from './openaiToolCalls.js';
import { InputWatch } from './toolInputProgress.js';
import { MAX_TOOL_INPUT_BYTES, MAX_TOOL_REQUESTS, unpairedTools } from '../tools/tools.js';

export interface OpenAIResponsesModelOptions {
  readonly apiKey: string;
  readonly model: string;
  /** Address of the server. Defaults to the OpenAI API. */
  readonly baseURL?: string;
  /** How often a failed request is retried. The SDK's default is two. */
  readonly maxRetries?: number;
  /** In place of the network, for tests. */
  readonly fetch?: typeof fetch;
  /** Writes a line to the core's log. Never given content from a reply. */
  readonly log?: (text: string) => void;
  /** The levels refused so far, shared with the other models and the list of models. */
  readonly refusedLevels?: RefusedLevels;
}

/** The name this adapter puts on the provider blocks it keeps. */
const ADAPTER = 'openai-responses';

/** The most reasoning items of one reply that are kept, and the most characters of one. */
const MAX_REASONING_ITEMS = 16;
const MAX_REASONING_CHARS = 1024 * 1024;

/**
 * Creates a model that talks to the Responses API of OpenAI. It is the API
 * on which a model of OpenAI may think and ask for tools in the same reply.
 *
 * Nothing is stored at OpenAI: every request carries the whole conversation.
 * What a model thought comes back as an encrypted item, is kept with the
 * reply, and goes back with later requests to the same model at the same
 * address, so that the model goes on from its own thinking.
 */
export function createOpenAIResponsesModel(options: OpenAIResponsesModelOptions): Model {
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
  /**
   * The fields this model refused, each left out from then on: the readable
   * summary of the thinking, and the encrypted item. An account may be
   * refused the summary, and a model that does not think refuses both. Each
   * is its own: a refusal of one keeps the others. Refused levels are kept
   * apart, for every model of the address.
   */
  const refuses = { summary: false, include: false };
  const refusedLevels = options.refusedLevels ?? new RefusedLevels();
  const ownLevels = openaiLevels(options.model);
  const levels = (): readonly Effort[] => refusedLevels.without(baseURL, options.model, ownLevels);
  const checkLevel = levelCheck(log);
  /** Noted with a conversation whose kept thinking the API no longer takes. */
  const noReplay = `${ADAPTER}|${baseURL}|no-replay`;

  return {
    effortLevels(): Promise<readonly Effort[]> {
      return Promise.resolve(levels());
    },
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const offered = request.tools ?? [];
      // Refused before anything is sent: the server would reject it, and
      // what it says would be its wording for a mistake of this code.
      const unpaired = unpairedTools(request.messages);
      if (unpaired !== undefined) {
        throw new Error(`the conversation cannot be sent: ${unpaired}`);
      }
      /** What the reply is made of, each by the place the server gives it. */
      const calls = new Map<number, WrittenCall>();
      const texts = new Map<number, string>();
      const reasoning = new Map<number, unknown>();
      /** The phase the server gave a message of the reply, to go back with it. */
      const phases = new Map<number, string>();
      /** The thinking blocks that have started and not ended. */
      const thinking = new Set<number>();
      let servedBy: string | undefined;
      let usage: ModelUsage | undefined;
      let refused = false;
      /** How the server said the reply ended, and what cut it off if anything did. */
      let ended: 'completed' | 'incomplete' | undefined;
      let cutBy: string | undefined;
      const write = (place: number, text: string): void => {
        texts.set(place, (texts.get(place) ?? '') + text);
      };
      try {
        // With none, the model's own default holds.
        let effort = checkLevel(
          // Thinking is off by default on some models, and nothing here tells which.
          request.effortIsOwn === true ? undefined : request.effort,
          levels(),
        );
        /** What the next request carries, by what the model has not refused. */
        const carries = () => ({
          summary: !refuses.summary,
          effort,
          include: !refuses.include,
        });
        const send = (
          carried: ReturnType<typeof carries>,
          input: OpenAI.Responses.ResponseInputItem[],
        ) =>
          client.responses.create(
            {
              model: options.model,
              // The standing instructions are the first message, and not the field
              // the API has for them: newer models read that field after the
              // messages, so it is never read from the cache, while what
              // stands first is.
              input: [
                ...(request.system === undefined || request.system === ''
                  ? []
                  : [{ role: 'developer' as const, content: request.system }]),
                ...input,
              ],
              // In the order given, which stays the same from request to request.
              ...(offered.length === 0
                ? {}
                : {
                    tools: offered.map((tool) => ({
                      type: 'function' as const,
                      name: tool.name,
                      description: tool.description,
                      parameters: tool.inputSchema,
                      strict: false,
                    })),
                  }),
              stream: true,
              // The conversation lives here, and no copy of it at the provider.
              store: false,
              ...(carried.summary || carried.effort !== undefined
                ? {
                    reasoning: {
                      ...(carried.summary ? { summary: 'auto' as const } : {}),
                      ...(carried.effort === undefined ? {} : { effort: carried.effort }),
                    },
                  }
                : {}),
              ...(carried.include ? { include: ['reasoning.encrypted_content' as const] } : {}),
            },
            { signal: request.signal },
          );
        let events: Awaited<ReturnType<typeof send>>;
        let replays = request.memory?.get(noReplay) === undefined;
        for (;;) {
          const { input, replayed } = toInput(
            request.messages,
            baseURL,
            options.model,
            replays,
            request.imageData,
          );
          const carried = carries();
          try {
            events = await send(carried, input);
            if (!replays) {
              request.memory?.set(noReplay, 'yes');
            }
            break;
          } catch (error) {
            const refusedField = refusedThinkingField(error);
            if (refusedField === 'effort' && carried.effort !== undefined) {
              refusedLevels.add(baseURL, options.model, [carried.effort]);
              effort = undefined;
              log(
                `the API refused the effort ${carried.effort} for this model; it is sent from now on without`,
              );
            } else if (refusedField === 'summary' && carried.summary) {
              // Only the summary: the item is what the model goes on from.
              refuses.summary = true;
              log(
                'the API refused the summary of the thinking; it is asked for from now on without',
              );
            } else if (
              refusedField === 'reasoning' &&
              (carried.summary || carried.effort !== undefined)
            ) {
              // The whole of reasoning, or a part of it this code does not send.
              refuses.summary = true;
              refusedLevels.add(baseURL, options.model, ownLevels);
              effort = undefined;
              log('the API refused the reasoning field; it is sent from now on without');
            } else if (refusedField === 'include' && carried.include) {
              refuses.include = true;
              log('the API refused the encrypted thinking; it is asked for from now on without');
            } else if (replayed && isRefusal(error)) {
              // Kept thinking is sealed for the account that received it. With
              // another key it is refused, and the conversation goes on without it.
              replays = false;
              log(
                'the API refused a request that replayed kept thinking; it is sent again without',
              );
            } else {
              throw error;
            }
          }
        }
        for await (const event of events) {
          // Every field is read defensively: what a server sends is not trusted.
          const loose = event as LooseEvent;
          const place = placeOf(loose.output_index);
          const item = loose.item ?? undefined;
          switch (loose.type) {
            case 'response.created':
            case 'response.in_progress':
              servedBy = nameOf(loose.response) ?? servedBy;
              break;
            case 'response.output_item.added':
              if (place === undefined || item === undefined) {
                break;
              }
              if (item.type === 'reasoning' && !thinking.has(place)) {
                thinking.add(place);
                yield { type: 'thinking', block: place, step: 'start' };
              }
              // One more than are run at once is kept, so that too many are
              // seen as too many. Any further one is not kept at all.
              if (
                item.type === 'function_call' &&
                !calls.has(place) &&
                calls.size <= MAX_TOOL_REQUESTS
              ) {
                const id = item.call_id;
                const name = typeof item.name === 'string' ? item.name : '';
                const call: WrittenCall = {
                  key: randomUUID(),
                  // One character more than a name may have is kept, so that a
                  // name that is too long is seen as one that was not offered.
                  name: name.slice(0, MAX_NAME_LENGTH + 1),
                  rawInput: '',
                  bytes: 0,
                  started: name !== '',
                  ...(name === '' ? {} : { watch: new InputWatch(name) }),
                  ...(typeof id === 'string' && id !== '' && id.length <= MAX_ID_LENGTH
                    ? { providerId: id }
                    : {}),
                };
                calls.set(place, call);
                if (call.started) {
                  yield { type: 'tool', key: call.key, step: 'start', name: call.name };
                }
              }
              break;
            case 'response.function_call_arguments.delta': {
              const call = place === undefined ? undefined : calls.get(place);
              if (call !== undefined && typeof loose.delta === 'string') {
                call.bytes += Buffer.byteLength(loose.delta);
                if (call.bytes <= MAX_TOOL_INPUT_BYTES) {
                  call.rawInput += loose.delta;
                }
                const progress = call.watch?.grown(call.rawInput);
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
              break;
            }
            case 'response.output_text.delta':
              if (place !== undefined && typeof loose.delta === 'string' && loose.delta !== '') {
                write(place, loose.delta);
                yield { type: 'text', text: loose.delta };
              }
              break;
            case 'response.refusal.delta':
              // A refusal is written to its own field. It is shown like any other text.
              if (place !== undefined && typeof loose.delta === 'string' && loose.delta !== '') {
                refused = true;
                write(place, loose.delta);
                yield { type: 'text', text: loose.delta };
              }
              break;
            case 'response.reasoning_summary_part.added':
              // A summary comes in parts. A later part begins a new paragraph.
              if (
                place !== undefined &&
                thinking.has(place) &&
                typeof loose.summary_index === 'number' &&
                loose.summary_index > 0
              ) {
                yield { type: 'thinking', block: place, step: 'text', text: '\n\n' };
              }
              break;
            case 'response.reasoning_summary_text.delta':
              if (
                place !== undefined &&
                thinking.has(place) &&
                typeof loose.delta === 'string' &&
                loose.delta !== ''
              ) {
                yield { type: 'thinking', block: place, step: 'text', text: loose.delta };
              }
              break;
            case 'response.output_item.done':
              if (place !== undefined && item?.type === 'message') {
                const phase = phaseOf(item);
                if (phase !== undefined) {
                  phases.set(place, phase);
                }
              }
              if (place === undefined || item?.type !== 'reasoning') {
                break;
              }
              if (reasoning.size < MAX_REASONING_ITEMS) {
                const kept = keptReasoning(item);
                if (kept !== undefined) {
                  reasoning.set(place, kept);
                }
              }
              if (thinking.delete(place)) {
                yield { type: 'thinking', block: place, step: 'end' };
              }
              break;
            case 'response.completed':
            case 'response.incomplete': {
              ended = loose.type === 'response.completed' ? 'completed' : 'incomplete';
              servedBy = nameOf(loose.response) ?? servedBy;
              const reason = loose.response?.incomplete_details?.reason;
              cutBy = typeof reason === 'string' ? reason : undefined;
              const counted = loose.response?.usage;
              if (counted) {
                // This API counts cached input inside the input tokens already.
                usage = checkedUsage({
                  inputTokens: counted.input_tokens,
                  outputTokens: counted.output_tokens,
                  cacheReadTokens: counted.input_tokens_details?.cached_tokens,
                  cacheWriteTokens: counted.input_tokens_details?.cache_write_tokens,
                });
              }
              break;
            }
            case 'response.failed':
              throw failure(loose.response?.error, options.apiKey);
            case 'error':
              throw failure(loose, options.apiKey);
            default:
              break;
          }
        }
      } catch (error) {
        if (request.signal.aborted) {
          return;
        }
        throw toModelError(error, options.apiKey);
      }
      // A cancelled stream can also end without an error.
      if (request.signal.aborted) {
        return;
      }
      for (const block of thinking) {
        yield { type: 'thinking', block, step: 'end' };
      }
      const reason = stopReason(ended, cutBy, refused, calls.size > 0 && offered.length > 0);
      // Only a reply that ended to wait for tools has written its requests
      // whole. After any other end they were cut off.
      const requests = new Map(
        [...calls].map(([place, call]) => [
          place,
          writtenRequest(call, reason === 'tool_use', offered),
        ]),
      );
      for (const [place, call] of [...calls].sort(([one], [other]) => one - other)) {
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
          state: requests.get(place)?.state ?? 'incomplete',
        };
      }
      // The thinking goes back only with a reply that was written whole:
      // an item of thinking without what followed it is refused later.
      const whole = reason === 'tool_use' || reason === 'end';
      const parts: MessagePart[] = [];
      const places = new Set([
        ...texts.keys(),
        ...calls.keys(),
        ...(whole ? reasoning.keys() : []),
      ]);
      for (const place of [...places].sort((one, other) => one - other)) {
        const block = whole ? reasoning.get(place) : undefined;
        if (block !== undefined) {
          parts.push({
            kind: 'provider',
            source: { adapter: ADAPTER, endpoint: baseURL, model: options.model, block },
          });
        }
        const text = texts.get(place);
        if (text !== undefined && text !== '') {
          const phase = phases.get(place);
          parts.push({
            kind: 'text',
            text,
            ...(phase === undefined
              ? {}
              : {
                  source: {
                    adapter: ADAPTER,
                    endpoint: baseURL,
                    model: options.model,
                    block: { phase },
                  },
                }),
          });
        }
        const made = requests.get(place);
        if (made !== undefined) {
          parts.push({ kind: 'tool-request', request: made });
        }
      }
      yield {
        type: 'end',
        reason,
        ...(usage === undefined ? {} : { usage }),
        ...(servedBy === undefined ? {} : { model: servedBy }),
        // A reply of text alone, with nothing to go back, is kept as the text it streamed.
        ...(parts.some((part) => part.kind !== 'text' || part.source !== undefined)
          ? { parts }
          : {}),
      };
    },
  };
}

/** A stream event as a server may really send it. */
interface LooseEvent {
  readonly type?: unknown;
  readonly output_index?: unknown;
  readonly summary_index?: unknown;
  readonly delta?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
  readonly item?: {
    readonly type?: unknown;
    readonly id?: unknown;
    readonly call_id?: unknown;
    readonly name?: unknown;
    readonly phase?: unknown;
    readonly summary?: unknown;
    readonly encrypted_content?: unknown;
  } | null;
  readonly response?: {
    readonly model?: unknown;
    readonly error?: { readonly code?: unknown; readonly message?: unknown } | null;
    readonly incomplete_details?: { readonly reason?: unknown } | null;
    readonly usage?: {
      readonly input_tokens?: unknown;
      readonly output_tokens?: unknown;
      readonly input_tokens_details?: {
        readonly cached_tokens?: unknown;
        readonly cache_write_tokens?: unknown;
      } | null;
    } | null;
  } | null;
}

/** The place of an item in the reply, when the server gave a usable one. */
function placeOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nameOf(response: LooseEvent['response']): string | undefined {
  const model = response?.model;
  return typeof model === 'string' && model !== '' ? model : undefined;
}

/**
 * An item of thinking as it is kept to go back: its id, its summary and its
 * encrypted content, and nothing else a server put in it. Without encrypted
 * content there is nothing to go back, and nothing is kept.
 */
function keptReasoning(
  item: NonNullable<LooseEvent['item']>,
): OpenAI.Responses.ResponseReasoningItem | undefined {
  const { id, encrypted_content: content, summary } = item;
  if (
    typeof id !== 'string' ||
    id === '' ||
    id.length > MAX_ID_LENGTH ||
    typeof content !== 'string' ||
    content === '' ||
    content.length > MAX_REASONING_CHARS
  ) {
    return undefined;
  }
  const lines: { type: 'summary_text'; text: string }[] = [];
  let length = 0;
  for (const entry of Array.isArray(summary) ? (summary as unknown[]) : []) {
    const text = (entry as { text?: unknown } | null)?.text;
    if (typeof text === 'string') {
      length += text.length;
      if (length > MAX_REASONING_CHARS) {
        break;
      }
      lines.push({ type: 'summary_text', text });
    }
  }
  return { type: 'reasoning', id, summary: lines, encrypted_content: content };
}

/** Whether the API refused a request as it was written. */
function isRefusal(error: unknown): error is InstanceType<typeof OpenAI.APIError> {
  return error instanceof OpenAI.APIError && (error.status as unknown) === 400;
}

/**
 * The thinking field a request was refused for, by the field the refusal
 * names, if it names one: the effort and the summary only by their exact
 * names, any other part of reasoning as the whole of it.
 */
function refusedThinkingField(
  error: unknown,
): 'effort' | 'summary' | 'reasoning' | 'include' | undefined {
  const param: unknown = isRefusal(error) ? error.param : undefined;
  if (typeof param !== 'string') {
    return undefined;
  }
  if (param === 'reasoning.effort') {
    return 'effort';
  }
  if (param === 'reasoning.summary') {
    return 'summary';
  }
  return param === 'reasoning' || param.startsWith('reasoning.')
    ? 'reasoning'
    : param.startsWith('include')
      ? 'include'
      : undefined;
}

/** A failure the server told of inside the stream. */
function failure(
  error: { readonly code?: unknown; readonly message?: unknown } | null | undefined,
  apiKey: string,
): ModelError {
  const code = typeof error?.code === 'string' ? error.code : '';
  const said = typeof error?.message === 'string' ? redact(error.message, apiKey) : undefined;
  return new ModelError(
    KIND_BY_ERROR_CODE.get(code) ?? 'unexpected',
    said ?? 'the reply failed',
    undefined,
    said,
  );
}

function stopReason(
  ended: 'completed' | 'incomplete' | undefined,
  cutBy: string | undefined,
  refused: boolean,
  waits: boolean,
): ModelStopReason {
  if (ended === undefined) {
    // A reply that was cut off must not be shown as complete.
    throw new ModelError('unexpected', 'the reply ended without saying how');
  }
  if (refused) {
    return 'refusal';
  }
  if (ended === 'completed') {
    return waits ? 'tool_use' : 'end';
  }
  if (cutBy === 'max_output_tokens') {
    return 'max_tokens';
  }
  if (cutBy === 'content_filter') {
    return 'refusal';
  }
  // The reason is the server's text and is left out of the message.
  throw new ModelError('unexpected', 'the reply was cut off for an unexpected reason');
}

function toInputContent(
  piece: Piece,
): OpenAI.Responses.ResponseInputText | OpenAI.Responses.ResponseInputImage {
  return 'text' in piece
    ? { type: 'input_text', text: piece.text }
    : { type: 'input_image', detail: 'auto', image_url: piece.image.url };
}

/**
 * The history as the Responses API takes it: what was said as messages, a
 * tool request and its result as items of their own that name each other,
 * and the thinking this adapter kept, each item before what it led to. The
 * thinking of another adapter, address or model is left out, and so is
 * thinking that nothing of its reply follows, which the API refuses.
 */
export function toInput(
  messages: ModelRequest['messages'],
  endpoint: string,
  model: string,
  replays: boolean,
  imageData: ModelRequest['imageData'],
): { readonly input: OpenAI.Responses.ResponseInputItem[]; readonly replayed: boolean } {
  const { ids, idOf } = toolCallIds();
  const sent: OpenAI.Responses.ResponseInputItem[] = [];
  let replayed = false;
  const mine = (source: ProviderBlock | undefined): boolean =>
    source?.adapter === ADAPTER && source.endpoint === endpoint && source.model === model;
  for (const message of messages) {
    if (message.role === 'assistant') {
      /** Thinking that waits for what it led to. */
      let waiting: OpenAI.Responses.ResponseInputItem[] = [];
      const follow = (item: OpenAI.Responses.ResponseInputItem): void => {
        replayed ||= waiting.length > 0;
        sent.push(...waiting, item);
        waiting = [];
      };
      for (const part of message.parts) {
        if (part.kind === 'text' && part.text !== '') {
          const phase = mine(part.source) ? phaseOf(part.source?.block) : undefined;
          follow({
            role: 'assistant',
            content: part.text,
            ...(phase === undefined ? {} : { phase }),
          });
        } else if (part.kind === 'provider') {
          const item = replays && mine(part.source) ? sealedThinking(part.source.block) : undefined;
          if (item !== undefined) {
            waiting.push(item);
          }
        } else if (part.kind === 'tool-request') {
          follow({
            type: 'function_call',
            call_id: idOf(part.request),
            name: part.request.name,
            // What was written badly is no JSON a server would take.
            // Its result says what was wrong.
            arguments: part.request.state === 'valid' ? JSON.stringify(part.request.input) : '{}',
          });
        }
      }
      continue;
    }
    let noted = '';
    let results = false;
    for (const part of message.parts) {
      if (part.kind === 'text' && part.note === true) {
        noted += part.text;
      } else if (part.kind === 'tool-result') {
        results = true;
        const { images, failed } = part.result;
        const content = failed ? `${TOOL_FAILURE_MARK}${part.result.content}` : part.result.content;
        sent.push({
          type: 'function_call_output',
          call_id: ids.get(part.result.requestKey) ?? '',
          output:
            images === undefined
              ? content
              : [{ text: content }, ...imagePieces(images, imageData)].map(toInputContent),
        });
      }
    }
    const pieces = piecesOf(
      message.parts.filter((part) => part.kind === 'text' && part.note !== true),
      imageData,
    );
    // iCode's notes after results go as a developer message: a message of
    // the user there would end the turn, and with it the model's reasoning
    // so far. They come before the person's words.
    if (noted !== '') {
      sent.push({ role: 'developer', content: noted });
    }
    if (!results || onlyText(pieces) !== '') {
      sent.push({ role: 'user', content: onlyText(pieces) ?? pieces.map(toInputContent) });
    }
  }
  return { input: sent, replayed };
}

/** The phase OpenAI gave a message of a reply, when it is one it names. */
function phaseOf(block: unknown): 'commentary' | 'final_answer' | undefined {
  const phase = (block as { phase?: unknown } | null | undefined)?.phase;
  return phase === 'commentary' || phase === 'final_answer' ? phase : undefined;
}

/** An item of thinking read back from what was kept, checked again before it is sent. */
function sealedThinking(block: unknown): OpenAI.Responses.ResponseReasoningItem | undefined {
  const kept = keptReasoning(block ?? {});
  return (block as { type?: unknown } | null)?.type === 'reasoning' ? kept : undefined;
}
