import type { ImageRef } from '@icode/protocol';
import type { MessagePart } from '../providers/model.js';

// Tools in the model interface: how a model is told which tools exist, how
// its requests for them arrive, and how results go back. Nothing here runs a
// tool: the loop of a turn does.
//
// Three things are kept apart. What happened is a record that is never
// changed. What a provider is sent is built from that record for each
// request. What a client is shown is a third thing, and never holds a block
// that belongs to a provider.

export interface ToolDefinition {
  /** The name the model uses. Letters, digits and underscores. */
  readonly name: string;
  readonly description: string;
  /** A JSON Schema of the input the tool takes. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/**
 * The most tool requests of one reply that are run. A reply may ask for
 * more: the first ones are run, and each further one is answered that it
 * was not, so that the model asks for it again and the turn goes on.
 */
export const MAX_TOOL_REQUESTS = 64;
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

/**
 * What can happen to a file. `undone`: undo_changes put it back to before an
 * earlier change. `redone`: it took back what had undone one.
 */
export const FILE_CHANGES = ['made', 'edited', 'deleted', 'undone', 'redone'] as const;
export type FileChange = (typeof FILE_CHANGES)[number];

export interface ChangedFile {
  /** As the tools name it: from the first folder of the workspace, or a whole path in another. */
  readonly path: string;
  readonly how: FileChange;
}

/** The files a tool changed, as iCode saw it happen. */
export interface ChangedFiles {
  readonly files: readonly ChangedFile[];
  /** How many more there were, when not all are named. */
  readonly more?: number;
}

/** The most bytes of names one result keeps: a command can change thousands of files. */
const MAX_CHANGED_BYTES = 4 * 1024;

/** The files for the result of a tool, as many as are named. Nothing when none changed. */
export function changedFiles(all: readonly ChangedFile[]): { readonly changed?: ChangedFiles } {
  let left = MAX_CHANGED_BYTES;
  const files = all.filter(({ path }) => {
    left -= Buffer.byteLength(path);
    return left >= 0;
  });
  const more = all.length - files.length;
  return all.length === 0 ? {} : { changed: { files, ...(more === 0 ? {} : { more }) } };
}

/** The answer to one tool request. */
export interface ToolResult {
  /** The key of the request it answers. */
  readonly requestKey: string;
  /** What the tool gave, or why it gave nothing. Text, and bounded by whoever made it. */
  readonly content: string;
  /** What the tool gave besides, for the model to see. */
  readonly images?: readonly ImageRef[];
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
  /** Set when the person stopped the request after they wrote them: they allow nothing any more. */
  readonly stopped?: true;
  /** Kept beside the content, and not told to the model with it. */
  readonly changed?: ChangedFiles;
}

/** How every result ends whose tool began and was not seen to its end. */
export const WHAT_IT_DID_IS_NOT_KNOWN = 'What it had done until then is not known.';

/**
 * The result given to a request whose tool was asked for and never
 * answered in the file: the turn ended, or its writer stopped, while it may
 * have run. Every reader gives the same words.
 */
export const NOT_KNOWN_RESULT = `The turn ended while this tool may have been running. ${WHAT_IT_DID_IS_NOT_KNOWN}`;

const NAME = /^[A-Za-z0-9_]{1,64}$/;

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
