import OpenAI from 'openai';
import { randomUUID } from 'node:crypto';
import {
  OPENAI_ADDRESS,
  REQUEST_OPTIONS,
  apartFromEnvironment,
  requestAddress,
} from './endpoint.js';
import {
  type MessagePart,
  type Model,
  ModelError,
  type ModelEvent,
  type ModelRequest,
  type ModelStopReason,
  type ModelUsage,
  checkedUsage,
} from './model.js';
import { redact } from './modelErrors.js';
import {
  KIND_BY_ERROR_CODE,
  MAX_ID_LENGTH,
  MAX_NAME_LENGTH,
  TOOL_FAILURE_MARK,
  type WrittenCall,
  toModelError,
  toolCallIds,
  writtenRequest,
} from './openai.js';
import { MAX_TOOL_INPUT_BYTES, MAX_TOOL_REQUESTS, unpairedTools } from './tools.js';

export interface OpenAIResponsesModelOptions {
  readonly apiKey: string;
  /** Model id, as OpenAI names it. */
  readonly model: string;
  /** Address of the server. Defaults to the OpenAI API. */
  readonly baseURL?: string;
  /** How often a failed request is retried. The SDK's default is two. */
  readonly maxRetries?: number;
  /** In place of the network, for tests. */
  readonly fetch?: typeof fetch;
}

/** The name this adapter puts on the provider blocks it keeps. */
const ADAPTER = 'openai-responses';

/** The most reasoning items of one reply that are kept, and the most characters of one. */
const MAX_REASONING_ITEMS = 64;
const MAX_REASONING_CHARS = 4 * 1024 * 1024;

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
  /**
   * Whether requests ask for the thinking: its readable summary and its
   * encrypted item. A model that does not think refuses the fields, and is
   * then asked without them from there on.
   */
  let asksThinking = true;

  return {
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
        const send = (thinks: boolean) =>
          client.responses.create(
            {
              model: options.model,
              ...(request.system === undefined || request.system === ''
                ? {}
                : { instructions: request.system }),
              input: toInput(request.messages, baseURL, options.model, thinks),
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
              ...(thinks
                ? {
                    reasoning: { summary: 'auto' as const },
                    include: ['reasoning.encrypted_content' as const],
                  }
                : {}),
            },
            { signal: request.signal },
          );
        let events: Awaited<ReturnType<typeof send>>;
        try {
          events = await send(asksThinking);
        } catch (error) {
          if (!asksThinking || !refusesThinking(error)) {
            throw error;
          }
          asksThinking = false;
          events = await send(false);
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
          parts.push({ kind: 'text', text });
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
        // A reply of text alone is kept as the text it streamed.
        ...(parts.some((part) => part.kind !== 'text') ? { parts } : {}),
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
function keptReasoning(item: NonNullable<LooseEvent['item']>): unknown {
  const { id, encrypted_content: content, summary } = item;
  if (
    typeof id !== 'string' ||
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

/** Whether a request was refused because the model takes no thinking fields. */
function refusesThinking(error: unknown): boolean {
  if (!(error instanceof OpenAI.APIError) || (error.status as unknown) !== 400) {
    return false;
  }
  const param: unknown = error.param;
  return (
    typeof param === 'string' && (param.startsWith('reasoning') || param.startsWith('include'))
  );
}

/** A failure the server told of inside the stream. */
function failure(
  error: { readonly code?: unknown; readonly message?: unknown } | null | undefined,
  apiKey: string,
): ModelError {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : 'the reply failed';
  return new ModelError(KIND_BY_ERROR_CODE.get(code) ?? 'unexpected', redact(message, apiKey));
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

/**
 * The history as the Responses API takes it: what was said as messages, a
 * tool request and its result as items of their own that name each other,
 * and the thinking this adapter kept, each item before what it led to. The
 * thinking of another adapter, address or model is left out.
 */
function toInput(
  messages: ModelRequest['messages'],
  endpoint: string,
  model: string,
  thinks: boolean,
): OpenAI.Responses.ResponseInputItem[] {
  const { ids, idOf } = toolCallIds();
  const sent: OpenAI.Responses.ResponseInputItem[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const part of message.parts) {
        if (part.kind === 'text' && part.text !== '') {
          sent.push({ role: 'assistant', content: part.text });
        } else if (part.kind === 'provider') {
          const { source } = part;
          if (
            thinks &&
            source.adapter === ADAPTER &&
            source.endpoint === endpoint &&
            source.model === model
          ) {
            sent.push(source.block as OpenAI.Responses.ResponseReasoningItem);
          }
        } else if (part.kind === 'tool-request') {
          sent.push({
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
    let text = '';
    let results = false;
    for (const part of message.parts) {
      if (part.kind === 'tool-result') {
        results = true;
        sent.push({
          type: 'function_call_output',
          call_id: ids.get(part.result.requestKey) ?? '',
          output: part.result.failed
            ? `${TOOL_FAILURE_MARK}${part.result.content}`
            : part.result.content,
        });
      } else if (part.kind === 'text') {
        text += part.text;
      }
    }
    if (!results || text !== '') {
      sent.push({ role: 'user', content: text });
    }
  }
  return sent;
}
