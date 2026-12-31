import type { MessagePart } from './model.js';

// Tools in the model interface: how a model is told which tools exist, how
// its requests for them arrive, and how results go back. Nothing here runs a
// tool. The loop that does comes after, and so do the tools themselves.
//
// Three things are kept apart from the start. What happened is a record
// that is never changed. What a provider is sent is built from that record
// for each request. What a client is shown is a third thing, and never
// holds a block that belongs to a provider.

/** A tool a model may ask for. */
export interface ToolDefinition {
  /** The name the model uses. Letters, digits and underscores. */
  readonly name: string;
  /** What the tool does, for the model to read. */
  readonly description: string;
  /** A JSON Schema of the input the tool takes. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/**
 * The most tool requests of one reply that are run. A reply may ask for
 * more: the first ones are run, and each further one is answered that it
 * was not, so that the model asks for it again and the turn goes on.
 */
export const MAX_TOOL_REQUESTS = 16;
/**
 * The most tool requests of one reply that are kept at all. No model asks
 * for so many: a reply with more is given up, so that a server that sends
 * requests without end is not listened to without end.
 */
export const MAX_KEPT_TOOL_REQUESTS = 128;
/** What a request past the most is answered. */
export const TOO_MANY_TOOL_REQUESTS = `the reply asked for more than ${String(MAX_TOOL_REQUESTS)} tools at once, and this one came after them. Ask for it again`;
/** The most bytes the input of one tool request may have, as the model wrote it. */
export const MAX_TOOL_INPUT_BYTES = 1024 * 1024;

/**
 * A request of the model for a tool, as far as it got.
 *
 * `valid`: the input is whole and is a JSON object, and the name is one of
 * the tools that were offered. `invalid`: the input is whole and something
 * is wrong, which `problem` says; the model is told so that it can correct
 * itself, and nothing is run. `incomplete`: the reply ended while the input
 * was being written; nothing is run and nothing is answered.
 */
export type ToolRequest = {
  /** Names this request in iCode. It never changes, whatever the provider calls it. */
  readonly key: string;
  /** What the provider calls it, when it gave it an id. */
  readonly providerId?: string;
  /** The tool asked for. Empty when the model gave none. */
  readonly name: string;
  /** The input exactly as the model wrote it. */
  readonly rawInput: string;
} & (
  | { readonly state: 'valid'; readonly input: Readonly<Record<string, unknown>> }
  | { readonly state: 'invalid' | 'incomplete'; readonly problem: string }
);

/** The answer to one tool request. */
export interface ToolResult {
  /** The key of the request it answers. */
  readonly requestKey: string;
  /** What the tool gave, or why it gave nothing. Text, and bounded by whoever made it. */
  readonly content: string;
  /** Whether the tool failed, was refused or was stopped. */
  readonly failed: boolean;
  /**
   * What the person wrote when they were asked about this request, whole and
   * in their own words. Kept beside the content, which tells the model the
   * same: a command can write words that look like an answer, so nobody has
   * to find one in there.
   */
  readonly said?: string;
  /** Set when those words were a clear yes to this request. */
  readonly agreed?: true;
}

/**
 * The result given to a request whose tool was asked for and never
 * answered in the file: the turn ended, or its writer stopped, while it may
 * have run. Every reader gives the same words.
 */
export const NOT_KNOWN_RESULT =
  'The turn ended while this tool may have been running. What it had done until then is not known.';

const NAME = /^[A-Za-z0-9_]{1,64}$/;

/** Whether a name is one a tool may have. */
export function isToolName(value: unknown): value is string {
  return typeof value === 'string' && NAME.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Freezes a value that came from JSON, and everything in it. */
function frozen<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) {
      frozen(member);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Judges a tool request whose input is whole: by its name, which must be
 * one of those offered, and by its input, which must be a JSON object of a
 * bounded size. What is wrong is said in words the model can act on.
 */
export function completedToolRequest(
  call: {
    readonly key: string;
    readonly providerId?: string;
    readonly name: string;
    readonly rawInput: string;
  },
  offered: readonly ToolDefinition[],
): ToolRequest {
  const base = {
    key: call.key,
    ...(call.providerId === undefined ? {} : { providerId: call.providerId }),
    name: call.name,
    rawInput: call.rawInput,
  };
  const invalid = (problem: string): ToolRequest => ({ ...base, state: 'invalid', problem });
  if (call.name === '') {
    return invalid('the request names no tool');
  }
  if (!offered.some((tool) => tool.name === call.name)) {
    return invalid(`there is no tool named ${JSON.stringify(call.name.slice(0, 64))}`);
  }
  if (new TextEncoder().encode(call.rawInput).length > MAX_TOOL_INPUT_BYTES) {
    return invalid('the input is larger than a tool input may be');
  }
  let input: unknown;
  try {
    // A request without any input is one with an empty object.
    input = call.rawInput.trim() === '' ? {} : JSON.parse(call.rawInput);
  } catch {
    return invalid('the input is not valid JSON');
  }
  if (!isPlainObject(input)) {
    return invalid('the input is not a JSON object');
  }
  // Just parsed, so nothing else holds it; frozen all the way down, so
  // that what was judged is what is run and what is shown.
  return { ...base, state: 'valid', input: frozen(input) };
}

/** A tool request that was cut off before its input was whole. */
export function incompleteToolRequest(call: {
  readonly key: string;
  readonly providerId?: string;
  readonly name: string;
  readonly rawInput: string;
}): ToolRequest {
  return {
    key: call.key,
    ...(call.providerId === undefined ? {} : { providerId: call.providerId }),
    name: call.name,
    rawInput: call.rawInput,
    state: 'incomplete',
    problem: 'the reply ended while the input was being written',
  };
}

/** The tool requests of a reply, in the order the model made them. */
export function toolRequestsOf(parts: readonly MessagePart[]): readonly ToolRequest[] {
  return parts.flatMap((part) => (part.kind === 'tool-request' ? [part.request] : []));
}

/**
 * Why the tool requests of a reply cannot be acted on as a group, if they
 * cannot: two have the same key. Then none is run.
 */
export function toolRequestsProblem(requests: readonly ToolRequest[]): string | undefined {
  if (new Set(requests.map((request) => request.key)).size !== requests.length) {
    return 'two tool requests of the reply have the same key';
  }
  return undefined;
}

/** A part of a message as a client may be given it. */
export type ShownPart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'tool-request';
      readonly key: string;
      readonly name: string;
      readonly state: ToolRequest['state'];
      /** The input, when it is valid. */
      readonly input?: Readonly<Record<string, unknown>>;
      /** What is wrong, when it is not. */
      readonly problem?: string;
    }
  | {
      readonly kind: 'tool-result';
      readonly requestKey: string;
      readonly content: string;
      readonly failed: boolean;
    };

/**
 * The parts of a message as a client may be given them. A block that
 * belongs to a provider is left out whole, and so is the block a text or a
 * tool request was read from, the provider's id of a request, and the raw
 * text of its input: none of that leaves the core.
 */
export function shownParts(parts: readonly MessagePart[]): readonly ShownPart[] {
  const shown: ShownPart[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      shown.push({ kind: 'text', text: part.text });
    } else if (part.kind === 'tool-request') {
      const { key, name } = part.request;
      shown.push(
        part.request.state === 'valid'
          ? {
              kind: 'tool-request',
              key,
              name,
              state: 'valid',
              // A copy of its own: what a client is given shares nothing
              // with what the core keeps.
              input: structuredClone(part.request.input),
            }
          : {
              kind: 'tool-request',
              key,
              name,
              state: part.request.state,
              problem: part.request.problem,
            },
      );
    } else if (part.kind === 'tool-result') {
      const { requestKey, content, failed } = part.result;
      shown.push({ kind: 'tool-result', requestKey, content, failed });
    }
  }
  return shown;
}

/**
 * Whether the tool requests and results in a run of messages are paired as
 * every provider needs them: each request of an assistant message is
 * answered in the very next message, once each and in the same order, and
 * no result stands without its request. A request that was cut off is never
 * sent, so it may not stand in these messages at all, and the keys of the
 * requests of one reply must be real and differ. The answer is what is
 * wrong, or nothing.
 *
 * This is what holds for every provider. What one provider asks beyond it,
 * such as the form of its ids, is its adapter's to check.
 */
export function unpairedTools(
  messages: readonly { readonly role: string; readonly parts: readonly MessagePart[] }[],
): string | undefined {
  let waiting: readonly string[] = [];
  for (const message of messages) {
    const results = message.parts.flatMap((part) =>
      part.kind === 'tool-result' ? [part.result.requestKey] : [],
    );
    if (waiting.length > 0 || results.length > 0) {
      if (waiting.length === 0) {
        return 'a tool result stands without the request it answers';
      }
      if (
        message.role !== 'user' ||
        results.length !== waiting.length ||
        results.some((key, place) => key !== waiting[place])
      ) {
        return 'the tool requests of a reply are not all answered in the next message, in their order';
      }
    }
    const requests = toolRequestsOf(message.parts);
    if (requests.length > 0 && message.role !== 'assistant') {
      return "a tool request stands in a message that is not the model's";
    }
    if (requests.some((request) => request.state === 'incomplete')) {
      return 'a tool request that was cut off stands in the conversation';
    }
    if (requests.some((request) => request.key === '')) {
      return 'a tool request has no key';
    }
    if (new Set(requests.map((request) => request.key)).size !== requests.length) {
      return 'two tool requests of a reply have the same key';
    }
    waiting = requests.map((request) => request.key);
  }
  return waiting.length === 0 ? undefined : 'the last reply asks for tools that have no result yet';
}
