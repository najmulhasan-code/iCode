import {
  type ContextSize,
  MAX_ELAPSED_MS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_TOOL_WORDS,
  type StopReason,
  TOOL_STATES,
  type ThinkingNote,
  type TokenUsage,
  type ToolState,
  codeBlocks,
} from '@icode/protocol';
import { type Shortening, userMessage } from './conversation.js';
import { withoutBlocks } from './drawings.js';
import { endpointId } from './endpoint.js';
import {
  EMPTY_STATE,
  JOURNAL_FORMAT,
  type JournalRecord,
  advance,
  jsonSnapshot,
} from './journal.js';
import {
  type ChatMessage,
  type MessagePart,
  type ProviderBlock,
  checkedUsage,
  messageText,
  sourceOf,
  textMessage,
} from './model.js';
import { type KeptState, keptIn } from './keptMessages.js';
import { SHORTEN_STEP } from './shortening.js';
import { NOT_KNOWN_RESULT, type ToolRequest, toolRequestsOf } from './tools.js';

// What the lines of a session's journal hold, in format 1, and how a session
// is rebuilt from them. Two things are rebuilt, and they differ on purpose:
// the conversation the model gets, which holds only the turns that were kept,
// and what a person is shown, which holds every turn.
//
// Nothing here reads or writes a file. The order of lines and their check
// values are the journal's business; this module checks what each line holds.
//
// What may change without a new format: a member may be added to a body, if
// a reader that does not know it loses nothing by ignoring it. A reader of
// format 1 ignores members it does not know. Everything else needs a new
// format: a new kind of line, a new value where the values are listed here
// (an outcome, a reason, a kind of part), and a member that changes what
// another member means. Within format 1 such a value is damage.
//
// A journal is as sensitive as the conversation it holds. It holds what the
// person wrote, the replies with the provider's own blocks, the address the
// requests went to, whose host and path may themselves be private, and what
// the tools gave the model: the contents of files and what commands wrote.
// It never holds a key or a header that the core sends, but a file or a
// command's output that a tool read can hold a secret, so a journal is as
// private as the project it came from. Of what is rebuilt here only the
// display may leave the core: the provider's blocks stay in it.
//
// A turn is one message of the person and the reply to it, as the core runs
// it. A message that never reached the core, such as one refused because no
// key was set, is no turn and is not saved.

/** A body could not be written: it would not be read back as what it was given as. */
export class SessionRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionRecordError';
  }
}

/**
 * Whom a turn was asked of: the adapter, its address and the model. `builder`
 * is the version of the adapter's way of turning a conversation into the
 * messages of a request, so that a later version can tell which lines were
 * written under an earlier one.
 *
 * It does not hold all that shapes a request. How much a reply may hold,
 * whether the request is cached, and whether the model thinks come from how
 * the adapter is set up and from what the provider says the model can do,
 * and both are asked anew when a session is rebuilt. So a rebuilt
 * conversation gives the same messages, and the same request only under the
 * same setup. None of it is saved here, where a key could come along with it.
 */
export interface RequestDescription {
  readonly adapter: string;
  readonly builder: number;
  /** The one written form of the address, for an adapter that has one. */
  readonly endpoint?: string;
  /** The model asked for. */
  readonly model?: string;
}

/** The time on the clock, in milliseconds since 1970 in UTC. It orders nothing inside a file. */
interface Timed {
  readonly at?: number;
}

export interface TurnStart extends Timed {
  readonly turn: number;
  /** What the person wrote, exactly. */
  readonly user: string;
  readonly request: RequestDescription;
  /** The notes told before what the person wrote, in order, as `userMessage` takes them. */
  readonly notes?: readonly string[];
  /** How many of the notes were waiting from before. The rest held for this message alone. */
  readonly pending?: number;
  /** The message joined the results that ended the kept turn before it. */
  readonly joins?: true;
}

/** What the person was shown of one tool request, as the panel was sent it. */
export interface ToolFact {
  readonly key: string;
  readonly name: string;
  readonly target?: string;
  readonly state: ToolState;
  readonly summary?: string;
  readonly output?: string;
}

/**
 * A drawing a reply wrote in place of an earlier one of its turn: the place of
 * that one among the code blocks of all replies of the turn, and the place of
 * the new one among those of this reply, both from zero.
 */
export interface Redrawn {
  readonly from: number;
  readonly to: number;
}

/**
 * One message a turn added after the person's: a reply of the model, the
 * results of the tools that reply asked for, or a note of iCode that asks for
 * a correction. Written the moment it is
 * complete, so that a turn is on disk up to its last whole step.
 */
export interface Step extends Timed {
  readonly turn: number;
  /** From 0 within the turn, with no gap. */
  readonly index: number;
  readonly message: ChatMessage;
  /** The thinking of a reply, for the display. */
  readonly thinking?: readonly ThinkingNote[];
  /** On a step of results: what the person was shown of each request. */
  readonly tools?: readonly ToolFact[];
  /** On a reply that corrects drawings: which of them, for the display. */
  readonly redrawn?: readonly Redrawn[];
}

/** What the core measured for a turn, each part known or left out. */
interface Measured {
  readonly elapsedMs?: number;
  readonly thinking?: readonly ThinkingNote[];
}

/**
 * The kind of a failure that did not come from the model. A failure of the
 * model is named by the kind its adapter gives. A reader takes any kind, as
 * a client does, and words the ones it knows.
 */
export const INTERNAL_FAILURE = 'internal';

/** Why nothing more was saved. */
export const SAVING_STOPPED = ['setting', 'too-large', 'full', 'failed'] as const;
/**
 * `setting`: the person turned saving off. `too-large`: a line, or the chat
 * with it, was larger than may be stored. `full`: the store had reached its
 * largest size. `failed`: a write was refused in any other way. A write that
 * fails leaves no line at all, since no line can be written after it: a file
 * may end without saying how.
 */
export type SavingStopped = (typeof SAVING_STOPPED)[number];

/**
 * How a turn ended. `kept`, on a turn that wrote steps, is how many of its
 * steps the conversation kept: 0 when it kept none of the turn. Such a turn
 * holds no `parts`: its steps are the reply.
 */
export type TurnEnd =
  /**
   * The model answered. `text` is what was written to the person. The
   * conversation keeps the turn exactly when `parts` is there: the reply as
   * the model must get it back, in order, with the provider's blocks. A reply
   * that was declined is never kept. One that was stopped is kept as its
   * text alone, so that no unfinished block goes back.
   */
  | ({
      readonly turn: number;
      readonly outcome: 'reply';
      readonly stopReason: StopReason;
      readonly text: string;
      readonly parts?: readonly MessagePart[];
      readonly usage?: TokenUsage;
      /** The size of the conversation after this turn. Only a kept turn has one. */
      readonly context?: ContextSize;
      /** The model that answered. */
      readonly model?: string;
      /** Set when another model than the one asked for wrote the reply or part of it. */
      readonly rerouted?: true;
      readonly kept?: number;
    } & Measured &
      Timed)
  /**
   * The request failed. `kind` names the failure, and whoever shows it finds
   * the words: no wording is saved. `text` is what was written before.
   */
  | ({
      readonly turn: number;
      readonly outcome: 'failed';
      readonly kind: string;
      readonly text: string;
      readonly kept?: number;
    } & Measured &
      Timed)
  /**
   * No outcome is known. `core-stopped`: the core stopped while the turn
   * ran, so a reply may have been produced and charged; a core that stops in
   * order writes this with what it had. `copied`: the turn was open in the
   * file this one continues, and that file was not sealed, so its writer may
   * still be running the turn.
   */
  | ({
      readonly turn: number;
      readonly outcome: 'interrupted';
      readonly why: 'core-stopped' | 'copied';
      readonly text?: string;
      readonly kept?: number;
    } & Measured &
      Timed)
  /**
   * The turn ended and its outcome was not saved, because saving had stopped.
   * It is written where a file continues one in which the turn stayed open
   * before the line that said saving stopped.
   */
  | {
      readonly turn: number;
      readonly outcome: 'not-saved';
      readonly why: SavingStopped;
    };

const STOP_REASON_NAMES: readonly string[] = ['end', 'max_tokens', 'refusal', 'cancelled', 'limit'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a value can be the time a request or a stretch of thinking took. */
function isDuration(value: unknown): value is number {
  return isCount(value) && value <= MAX_ELAPSED_MS;
}

/** Longer than any written address. */
const MAX_ENDPOINT_LENGTH = 2048;
/** The latest time a clock can state, in milliseconds since 1970. */
const MAX_TIME = 8_640_000_000_000_000;

/**
 * Whether a text can stand for an address in a line. A reader asks no more
 * than this: what it takes must not change when the way addresses are
 * written does, or files written before would no longer be read. An address
 * that is not in the one written form only fails to match its adapter, and
 * the block then goes as text.
 */
function isEndpoint(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_ENDPOINT_LENGTH;
}

/** Whether a text is the one written form of an address, which is what a writer writes. */
function isWrittenEndpoint(value: string): boolean {
  try {
    return endpointId(value) === value;
  } catch {
    return false;
  }
}

/** Whether a text names a model, where one is named. */
function isName(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** An object type with every member that may be undefined made one that may be absent. */
type Known<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** Leaves out the members that are undefined, so that a body says only what is known. */
function known<T extends Record<string, unknown>>(value: T): Known<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, member]) => member !== undefined),
  ) as Known<T>;
}

const NOT_THE_WRITTEN_FORM = 'an address is not written as an address is written';

/**
 * The body as a journal will hold it: what the reader makes of what was
 * given, and nothing else. So a body holds exactly the members this format
 * knows, whatever else the given object carried, and nothing is written
 * that would make its file unreadable later.
 */
function checkedBody<T extends object>(
  given: unknown,
  read: (body: Readonly<Record<string, unknown>>) => T | string,
  endpoints: (read: T) => readonly (string | undefined)[],
): Readonly<Record<string, unknown>> {
  const kept = jsonSnapshot(given)?.value;
  if (!isObject(kept)) {
    throw new SessionRecordError('a line holds something that JSON does not keep');
  }
  const back = read(kept);
  if (typeof back === 'string') {
    throw new SessionRecordError(back);
  }
  if (endpoints(back).some((endpoint) => endpoint !== undefined && !isWrittenEndpoint(endpoint))) {
    throw new SessionRecordError(NOT_THE_WRITTEN_FORM);
  }
  return jsonSnapshot(back)?.value as Readonly<Record<string, unknown>>;
}

/**
 * The body of the line that starts a turn.
 *
 * @throws SessionRecordError when it would not be read back, or holds an
 *   address that is not in its one written form.
 */
export function turnStartBody(start: TurnStart): Readonly<Record<string, unknown>> {
  return checkedBody(start, readTurnStart, (read) => [read.request.endpoint]);
}

/**
 * The body of the line that ends a turn.
 *
 * @throws SessionRecordError when it would not be read back, or holds an
 *   address that is not in its one written form.
 */
export function turnEndBody(end: TurnEnd): Readonly<Record<string, unknown>> {
  return checkedBody(end, readTurnEnd, (read) =>
    read.outcome === 'reply' ? (read.parts ?? []).map((part) => sourceOf(part)?.endpoint) : [],
  );
}

/**
 * The body of the line that holds one step of a turn.
 *
 * @throws SessionRecordError when it would not be read back, or holds an
 *   address that is not in its one written form.
 */
export function stepBody(step: Step): Readonly<Record<string, unknown>> {
  return checkedBody(step, readStep, (read) =>
    read.message.parts.map((part) => sourceOf(part)?.endpoint),
  );
}

/**
 * The body of the line that says the conversation was made shorter for the
 * model in the open turn, with the texts that stand for all before the line.
 * They are kept as they were sent, so that a chat that is opened again goes
 * on from the very same.
 *
 * @throws SessionRecordError when it would not be read back.
 */
export function shortenedBody(
  turn: number,
  lead: readonly string[],
): Readonly<Record<string, unknown>> {
  return checkedBody({ turn, lead }, readShortened, () => []);
}

function readShortened(
  body: Readonly<Record<string, unknown>>,
): { readonly turn: number; readonly lead: readonly string[] } | string {
  const { turn, lead } = body;
  return isCount(turn) &&
    Array.isArray(lead) &&
    lead.length > 0 &&
    lead.every((text): text is string => typeof text === 'string' && text !== '')
    ? { turn, lead }
    : 'a shortening does not say what stands in place of the conversation';
}

/** The body of the line that keeps a note to tell the model with the next message. */
export function pendingBody(text: string): Readonly<Record<string, unknown>> {
  if (text === '') {
    throw new SessionRecordError('a note to tell is empty');
  }
  return { text };
}

function readAt(body: Readonly<Record<string, unknown>>): Timed | string {
  if (body.at === undefined) {
    return {};
  }
  return isCount(body.at) && body.at <= MAX_TIME
    ? { at: body.at }
    : 'the time of a line is not a time';
}

function readRequest(value: unknown): RequestDescription | string {
  if (!isObject(value) || typeof value.adapter !== 'string' || value.adapter === '') {
    return 'a request names no adapter';
  }
  if (!isCount(value.builder)) {
    return 'a request names no version of building';
  }
  if (value.endpoint !== undefined && !isEndpoint(value.endpoint)) {
    return 'the address of a request is not an address';
  }
  if (value.model !== undefined && !isName(value.model)) {
    return 'the model of a request is not a name';
  }
  return known({
    adapter: value.adapter,
    builder: value.builder,
    endpoint: value.endpoint,
    model: value.model,
  });
}

/** Reads the body of a line that starts a turn, or says why it is not one. */
export function readTurnStart(body: Readonly<Record<string, unknown>>): TurnStart | string {
  if (!isCount(body.turn)) {
    return 'a turn starts without its number';
  }
  // As the protocol refuses a message without text.
  if (typeof body.user !== 'string' || body.user.trim() === '') {
    return 'a turn starts without its text';
  }
  const request = readRequest(body.request);
  if (typeof request === 'string') {
    return request;
  }
  const timed = readAt(body);
  if (typeof timed === 'string') {
    return timed;
  }
  let notes: string[] | undefined;
  if (body.notes !== undefined) {
    if (!Array.isArray(body.notes)) {
      return 'the notes of a turn are not a list';
    }
    notes = [];
    for (const note of body.notes as unknown[]) {
      if (typeof note !== 'string') {
        return 'a note of a turn is not text';
      }
      notes.push(note);
    }
  }
  if (
    body.pending !== undefined &&
    (!isCount(body.pending) || body.pending > (notes?.length ?? 0))
  ) {
    return 'a turn tells more waiting notes than it has';
  }
  if (body.joins !== undefined && body.joins !== true) {
    return 'a turn says in an unknown way that it joins the results before it';
  }
  return known({
    turn: body.turn,
    user: body.user,
    request,
    notes,
    pending: body.pending === 0 ? undefined : body.pending,
    joins: body.joins === true ? (true as const) : undefined,
    ...timed,
  });
}

function readToolRequest(value: unknown): ToolRequest | string {
  if (!isObject(value) || typeof value.key !== 'string' || value.key === '') {
    return 'a tool request has no key';
  }
  if (value.providerId !== undefined && typeof value.providerId !== 'string') {
    return 'the id a provider gave a tool request is not text';
  }
  if (typeof value.name !== 'string' || typeof value.rawInput !== 'string') {
    return 'a tool request has no name or no input as written';
  }
  const base = {
    key: value.key,
    ...known({ providerId: value.providerId }),
    name: value.name,
    rawInput: value.rawInput,
  };
  if (value.state === 'valid' && isObject(value.input)) {
    return { ...base, state: 'valid', input: value.input };
  }
  if (value.state === 'invalid' && typeof value.problem === 'string') {
    return { ...base, state: 'invalid', problem: value.problem };
  }
  // A request that was cut off never stands in a conversation.
  return 'a tool request is neither whole nor said to be wrong';
}

function readPart(value: unknown): MessagePart | string {
  if (!isObject(value)) {
    return 'a part of a reply is not an object';
  }
  let source: ProviderBlock | undefined;
  if (value.source !== undefined) {
    const from = value.source;
    if (!isObject(from) || typeof from.adapter !== 'string' || from.adapter === '') {
      return 'a part of a reply does not say which adapter it came from';
    }
    if (!isEndpoint(from.endpoint)) {
      return 'the address of a part of a reply is not an address';
    }
    if (from.model !== undefined && !isName(from.model)) {
      return 'the model of a part of a reply is not a name';
    }
    if (!('block' in from)) {
      return 'a part of a reply came from a provider and holds no block';
    }
    source = {
      ...known({ adapter: from.adapter, endpoint: from.endpoint, model: from.model }),
      block: from.block,
    };
  }
  if (value.kind === 'text' && typeof value.text === 'string') {
    if (value.note !== undefined) {
      // iCode's own note after results: never from a provider.
      return value.note === true && source === undefined
        ? { kind: 'text', text: value.text, note: true }
        : 'a note of iCode is not a plain text';
    }
    if (value.sent !== undefined) {
      // What the person sent while the model worked: never from a provider.
      const { sent, before } = value;
      if (before !== undefined && typeof before !== 'string') {
        return 'a message sent during a turn does not say which answer it came before';
      }
      return isCount(sent) && source === undefined
        ? { kind: 'text', text: value.text, sent, ...(before === undefined ? {} : { before }) }
        : 'a message sent during a turn is not a plain text with its number';
    }
    return source === undefined
      ? { kind: 'text', text: value.text }
      : { kind: 'text', text: value.text, source };
  }
  if (value.kind === 'provider' && source !== undefined) {
    return { kind: 'provider', source };
  }
  if (value.kind === 'tool-request') {
    const request = readToolRequest(value.request);
    if (typeof request === 'string') {
      return request;
    }
    return source === undefined
      ? { kind: 'tool-request', request }
      : { kind: 'tool-request', request, source };
  }
  if (value.kind === 'tool-result' && source === undefined) {
    const result = value.result;
    if (
      !isObject(result) ||
      typeof result.requestKey !== 'string' ||
      result.requestKey === '' ||
      typeof result.content !== 'string' ||
      typeof result.failed !== 'boolean'
    ) {
      return 'a tool result does not say what it answers, what it holds and whether it failed';
    }
    const { said, agreed } = result;
    if (
      (said !== undefined && typeof said !== 'string') ||
      (agreed !== undefined && (agreed !== true || said === undefined))
    ) {
      return 'what the person said about a tool request is no text';
    }
    return {
      kind: 'tool-result',
      result: {
        requestKey: result.requestKey,
        content: result.content,
        failed: result.failed,
        ...(said === undefined ? {} : { said }),
        ...(agreed === undefined ? {} : { agreed }),
      },
    };
  }
  return 'a part of a reply is of no known kind';
}

/** Whether a text can be words of a tool row, as the panel takes them. */
function isToolWords(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === 'string' && value.length <= MAX_TOOL_WORDS && !/[\r\n]/.test(value))
  );
}

function readToolFact(value: unknown): ToolFact | string {
  if (!isObject(value) || typeof value.key !== 'string' || value.key === '') {
    return 'a tool row names no request';
  }
  if (typeof value.name !== 'string' || !/^[A-Za-z0-9_]{1,64}$/.test(value.name)) {
    return 'a tool row names no tool';
  }
  if (!TOOL_STATES.includes(value.state as ToolState)) {
    return 'a tool row does not say how the tool ended';
  }
  if (!isToolWords(value.target) || !isToolWords(value.summary)) {
    return 'the words of a tool row are not words a row may have';
  }
  if (
    value.output !== undefined &&
    (typeof value.output !== 'string' || value.output.length > MAX_TOOL_OUTPUT_CHARS)
  ) {
    return 'the output of a tool row is not output a row may have';
  }
  return known({
    key: value.key,
    name: value.name,
    target: value.target,
    state: value.state as ToolState,
    summary: value.summary,
    output: value.output,
  });
}

/**
 * Reads the body of a step, or says why it is not one. What a step holds on
 * its own is checked here; how it follows the steps before it is checked
 * where a session is read.
 */
export function readStep(body: Readonly<Record<string, unknown>>): Step | string {
  if (!isCount(body.turn) || !isCount(body.index)) {
    return 'a step does not say its turn and its place';
  }
  const message = body.message;
  if (!isObject(message) || (message.role !== 'user' && message.role !== 'assistant')) {
    return 'a step holds no message';
  }
  if (!Array.isArray(message.parts) || message.parts.length === 0) {
    return 'the message of a step has no parts';
  }
  const parts: MessagePart[] = [];
  for (const item of message.parts as unknown[]) {
    const part = readPart(item);
    if (typeof part === 'string') {
      return part;
    }
    parts.push(part);
  }
  const results = parts.filter((part) => part.kind === 'tool-result');
  const notes = parts.filter(
    (part) => part.kind === 'text' && (part.note === true || part.sent !== undefined),
  );
  if (message.role === 'assistant' && (results.length > 0 || notes.length > 0)) {
    return "a reply of the model holds a tool's result, a note of iCode or words of the person";
  }
  // A step of results holds its results, and after them only iCode's notes
  // and what the person sent meanwhile. Notes alone ask for a correction.
  if (
    message.role === 'user' &&
    ((results.length === 0 && parts.some((part) => part.kind === 'text' && part.note !== true)) ||
      results.length + notes.length !== parts.length ||
      parts.slice(0, results.length).some((part) => part.kind !== 'tool-result'))
  ) {
    return 'a step of results holds more than results, notes of iCode and messages sent meanwhile';
  }
  const answers = new Set(results.map(({ result }) => result.requestKey));
  if (
    parts.some(
      (part) => part.kind === 'text' && part.before !== undefined && !answers.has(part.before),
    )
  ) {
    return 'a message sent during a turn came before an answer the step does not hold';
  }
  const measured = readMeasured(body);
  if (typeof measured === 'string') {
    return measured;
  }
  if (measured.elapsedMs !== undefined) {
    return 'a step says how long a turn took';
  }
  let tools: ToolFact[] | undefined;
  if (body.tools !== undefined) {
    if (message.role !== 'user' || !Array.isArray(body.tools)) {
      return 'tool rows stand outside a step of results';
    }
    const keys = new Set(
      parts.flatMap((part) => (part.kind === 'tool-result' ? [part.result.requestKey] : [])),
    );
    tools = [];
    for (const item of body.tools as unknown[]) {
      const fact = readToolFact(item);
      if (typeof fact === 'string') {
        return fact;
      }
      if (!keys.has(fact.key)) {
        return 'a tool row names a request this step does not answer';
      }
      tools.push(fact);
    }
  }
  if (
    body.redrawn !== undefined &&
    (message.role !== 'assistant' || !isRedrawnList(body.redrawn))
  ) {
    return 'a step does not say which drawings it corrects';
  }
  return known({
    turn: body.turn,
    index: body.index,
    redrawn: body.redrawn?.map(({ from, to }) => ({ from, to })),
    message: { role: message.role === 'user' ? ('user' as const) : ('assistant' as const), parts },
    thinking: measured.thinking,
    tools,
    at: measured.at,
  });
}

function isRedrawnList(value: unknown): value is Redrawn[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((one: unknown) => isObject(one) && isCount(one.from) && isCount(one.to))
  );
}

/**
 * Puts the drawings a reply corrected in their places in what is shown of its
 * turn, and gives the words of that reply that stand beside them.
 *
 * @param earlier The texts of the replies of the turn before this one.
 * @param shown What is shown of the turn. The texts in it are changed.
 */
function placeRedrawn(
  redrawn: readonly Redrawn[],
  text: string,
  earlier: readonly string[],
  shown: DisplayEntry[],
): string {
  const before = earlier.flatMap((one) =>
    codeBlocks(one).map(({ start, end }) => one.slice(start, end)),
  );
  const blocks = codeBlocks(text);
  const placed = redrawn.flatMap(({ from, to }) => {
    const was = before[from];
    const now = blocks[to];
    const at =
      was === undefined || now === undefined
        ? -1
        : shown.findIndex((entry) => entry.kind === 'reply' && entry.text.includes(was));
    const entry = shown[at];
    if (was === undefined || now === undefined || entry?.kind !== 'reply') {
      return [];
    }
    // A function, so that no sign in the drawing has a meaning of its own.
    const changed = entry.text.replace(was, () => text.slice(now.start, now.end));
    shown[at] = { ...entry, text: changed };
    return [now];
  });
  return withoutBlocks(text, placed);
}

function readMeasured(body: Readonly<Record<string, unknown>>): (Measured & Timed) | string {
  if (body.elapsedMs !== undefined && !isDuration(body.elapsedMs)) {
    return 'the time a turn took is not a time';
  }
  let thinking: ThinkingNote[] | undefined;
  if (body.thinking !== undefined) {
    if (!Array.isArray(body.thinking)) {
      return 'the thinking of a turn is not a list';
    }
    thinking = [];
    for (const note of body.thinking as unknown[]) {
      if (!isObject(note) || typeof note.summary !== 'string' || !isDuration(note.elapsedMs)) {
        return 'a stretch of thinking has no summary or no time';
      }
      thinking.push({ summary: note.summary, elapsedMs: note.elapsedMs });
    }
  }
  const timed = readAt(body);
  if (typeof timed === 'string') {
    return timed;
  }
  return { ...known({ elapsedMs: body.elapsedMs, thinking }), ...timed };
}

function readCounts(
  body: Readonly<Record<string, unknown>>,
): { usage?: TokenUsage; context?: ContextSize } | string {
  let usage: TokenUsage | undefined;
  if (body.usage !== undefined) {
    const counted = body.usage;
    // A count is there or is left out: nothing stands for one in a line.
    if (
      !isObject(counted) ||
      counted.cacheReadTokens === null ||
      counted.cacheWriteTokens === null
    ) {
      return 'the counts of a turn are not counts';
    }
    // The same check as when the counts arrived: the cache parts together
    // cannot be more than the input they are parts of.
    usage = checkedUsage({
      inputTokens: counted.inputTokens,
      outputTokens: counted.outputTokens,
      cacheReadTokens: counted.cacheReadTokens,
      cacheWriteTokens: counted.cacheWriteTokens,
    });
    if (usage === undefined) {
      return 'the counts of a turn are not counts that fit together';
    }
  }
  let context: ContextSize | undefined;
  if (body.context !== undefined) {
    const size = body.context;
    if (!isObject(size) || !isCount(size.usedTokens)) {
      return 'the context size of a turn is not a count';
    }
    // A limit is a count above zero, as where limits are taken from a provider.
    if (size.limitTokens !== undefined && (!isCount(size.limitTokens) || size.limitTokens === 0)) {
      return 'the context limit of a turn is not a limit';
    }
    context = known({ usedTokens: size.usedTokens, limitTokens: size.limitTokens });
  }
  return known({ usage, context });
}

/** Reads the parts of a kept reply, or says why they are not the parts of one. */
function readParts(
  value: unknown,
  stopReason: StopReason,
  text: string,
): readonly MessagePart[] | string {
  if (!Array.isArray(value)) {
    return 'the parts of a reply are not a list';
  }
  const parts: MessagePart[] = [];
  for (const item of value as unknown[]) {
    const part = readPart(item);
    if (typeof part === 'string') {
      return part;
    }
    if (part.kind === 'tool-request' || part.kind === 'tool-result') {
      return 'a reply kept whole holds a tool request or result: such a turn keeps steps';
    }
    parts.push(part);
  }
  // The conversation keeps a turn only when its reply holds text, so a list
  // without parts is refused here too.
  if (messageText({ role: 'assistant', parts }).trim() === '') {
    return 'a kept reply holds no text';
  }
  if (stopReason === 'refusal') {
    return 'a reply that was declined is kept';
  }
  if (stopReason === 'cancelled') {
    const [only] = parts;
    if (parts.length !== 1 || only?.kind !== 'text' || 'source' in only || only.text !== text) {
      return 'a reply that was stopped is kept as more than its text';
    }
  }
  return parts;
}

/** Reads the body of a line that ends a turn, or says why it is not one. */
export function readTurnEnd(body: Readonly<Record<string, unknown>>): TurnEnd | string {
  const { turn } = body;
  if (!isCount(turn)) {
    return 'a turn ends without its number';
  }
  if (body.outcome === 'not-saved') {
    return (SAVING_STOPPED as readonly unknown[]).includes(body.why)
      ? { turn, outcome: 'not-saved', why: body.why as SavingStopped }
      : 'a turn whose outcome was not saved does not say why';
  }
  const measured = readMeasured(body);
  if (typeof measured === 'string') {
    return measured;
  }
  if (body.kept !== undefined && !isCount(body.kept)) {
    return 'a turn does not say in a count how many of its steps were kept';
  }
  const kept = body.kept;
  if (body.outcome === 'interrupted') {
    if (body.why !== 'core-stopped' && body.why !== 'copied') {
      return 'an interrupted turn does not say why';
    }
    if (body.text !== undefined && typeof body.text !== 'string') {
      return 'the text of an interrupted turn is not text';
    }
    return {
      turn,
      outcome: 'interrupted',
      why: body.why,
      ...known({ text: body.text, kept }),
      ...measured,
    };
  }
  if (typeof body.text !== 'string') {
    return 'a turn ends without the text that was written';
  }
  if (body.outcome === 'failed') {
    return typeof body.kind === 'string' && body.kind !== ''
      ? {
          turn,
          outcome: 'failed',
          kind: body.kind,
          text: body.text,
          ...known({ kept }),
          ...measured,
        }
      : 'a failed turn does not say what failed';
  }
  if (body.outcome !== 'reply') {
    return 'a turn ends in a way this format does not know';
  }
  if (typeof body.stopReason !== 'string' || !STOP_REASON_NAMES.includes(body.stopReason)) {
    return 'a reply does not say how it stopped';
  }
  const stopReason = body.stopReason as StopReason;
  let parts: readonly MessagePart[] | undefined;
  if (body.parts !== undefined && kept !== undefined) {
    return 'a turn kept by its steps also holds a reply whole';
  }
  if (body.parts !== undefined) {
    const read = readParts(body.parts, stopReason, body.text);
    if (typeof read === 'string') {
      return read;
    }
    parts = read;
  } else if (stopReason === 'cancelled' && body.text.trim() !== '' && kept === undefined) {
    return 'a reply that was stopped after it wrote text is not kept';
  }
  if (body.model !== undefined && !isName(body.model)) {
    return 'the model that answered is not a name';
  }
  if (body.rerouted !== undefined && body.rerouted !== true) {
    return 'a reply says in an unknown way that another model answered';
  }
  const counts = readCounts(body);
  if (typeof counts === 'string') {
    return counts;
  }
  // The size is told only where the counts are those of the whole
  // conversation with the model that was asked: after a kept reply that
  // ended by itself or at its limit, written by that model alone.
  if (
    counts.context !== undefined &&
    ((parts === undefined && !(kept !== undefined && kept > 0)) ||
      stopReason === 'cancelled' ||
      body.rerouted === true)
  ) {
    return 'a reply has a context size that its counts cannot give';
  }
  return known({
    turn,
    outcome: 'reply' as const,
    stopReason,
    text: body.text,
    parts,
    model: body.model,
    rerouted: body.rerouted === true ? (true as const) : undefined,
    kept,
    ...counts,
    ...measured,
  });
}

/** The later of two times, either of which may not be known. */
function later(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? (a ?? b) : Math.max(a, b);
}

/** One thing a session shows, in order. Every turn is shown, kept or not. */
export type DisplayEntry =
  | ({ readonly kind: 'user'; readonly turn: number; readonly text: string } & Timed)
  /** What the model wrote. Without a stop reason it is what was written before the turn broke off. */
  | ({
      readonly kind: 'reply';
      readonly turn: number;
      readonly text: string;
      readonly stopReason?: StopReason;
    } & Measured)
  /** A failure, by its kind. Whoever shows it finds the words, as for a failure that just happened. */
  | {
      readonly kind: 'error';
      readonly turn: number;
      readonly failure: string;
      readonly elapsedMs?: number;
    }
  /**
   * `interrupted`: the core stopped while the turn ran; a reply may have been
   * produced and charged, and was not saved. `outcome-unknown`: the turn was
   * open in the file this one continues, whose writer may still be running
   * it. `open`: the turn has no end in this file, and the file does not say
   * why. Its writer may be running it now, or may have stopped without a
   * word; whoever knows which says so.
   */
  | {
      readonly kind: 'notice';
      readonly turn: number;
      readonly notice: 'interrupted' | 'outcome-unknown' | 'open';
      /** How long the turn had run, when the line that ended it says. */
      readonly elapsedMs?: number;
    }
  /** The outcome of the turn was not saved, because saving had stopped for this reason. */
  | {
      readonly kind: 'notice';
      readonly turn: number;
      readonly notice: 'not-saved';
      readonly why: SavingStopped;
    }
  /** What the person sent while the model worked, where the model read it. */
  | {
      readonly kind: 'sent';
      readonly turn: number;
      readonly text: string;
      /** What became of it, when the model kept it as a job of its own. */
      readonly state?: KeptState;
    }
  /** A tool the model asked for in a step, as the person was shown it. */
  | ({ readonly kind: 'tool'; readonly turn: number } & ToolFact);

/** How a file ends, when its last line says so. */
export type SessionEnd =
  /** Its writer will not write to this file again. It says nothing about the chat. */
  | { readonly kind: 'sealed' }
  /** Nothing after this line was saved, so the chat is not known to its end. */
  | { readonly kind: 'stopped'; readonly why: SavingStopped };

export interface SessionReading {
  /** The identity of the file, from its header. */
  readonly file: string;
  /** The conversation the model gets: the kept turns, in order, as they were stored. */
  readonly messages: readonly ChatMessage[];
  /** The number of the turn each message came from, one for each message. */
  readonly turnOf: readonly number[];
  /** The notes to tell the model with the next message of the person, in order. */
  readonly pending: readonly string[];
  /** What the adapters remember about the conversation, each key as last written. */
  readonly memory: ReadonlyMap<string, string>;
  /** Where the conversation was last made shorter for the model. */
  readonly shortening?: Shortening;
  /** The turns up to this one go to the model as their text only. */
  readonly textOnlyThrough?: number;
  /** What a person is shown. */
  readonly display: readonly DisplayEntry[];
  /** Every turn as it was recorded, so that nothing recorded is out of reach. */
  readonly turns: readonly {
    readonly start: TurnStart;
    readonly steps: readonly Step[];
    readonly end?: TurnEnd;
  }[];
  /** A turn that started and has no end in the file. */
  readonly open?: TurnStart;
  /**
   * The size of the conversation after the last turn, when that turn gave
   * one. `unavailable` when a reply gave none, and when a turn after a known
   * size failed, broke off or has not ended: an old size is not kept.
   * Absent when no reply was recorded and no size was ever known.
   */
  readonly context?: ContextSize | 'unavailable';
  /** The latest of the times the lines state. */
  readonly lastAt?: number;
  readonly end?: SessionEnd;
  /**
   * Why reading stopped before the last line, when it did: a line that does
   * not hold what its kind must hold, or stands where it may not. Everything
   * else in the reading is what came before that line.
   */
  readonly damage?: string;
}

/**
 * Rebuilds a session from the lines of its journal. A line that does not
 * hold what its kind must hold ends the reading there, as a line that is
 * not well written ends the reading of a journal: what came before it is
 * given, with the reason. The answer is only a reason when there is no
 * header to name the file.
 *
 * The lines may come from anywhere, so the order a journal keeps is checked
 * here again.
 */
export function readSession(records: readonly JournalRecord[]): SessionReading | string {
  const messages: ChatMessage[] = [];
  const turnOf: number[] = [];
  const pending: string[] = [];
  const memory = new Map<string, string>();
  const display: DisplayEntry[] = [];
  /** Where each message sent during a turn stands among what is shown. */
  const sentAt = new Map<MessagePart, number>();
  const turns: { start: TurnStart; steps: Step[]; end?: TurnEnd }[] = [];
  let file: string | undefined;
  let textOnlyThrough: number | undefined;
  let shortening: Shortening | undefined;
  let open: TurnStart | undefined;
  let end: SessionEnd | undefined;
  let context: ContextSize | 'unavailable' | undefined;
  let lastAt: number | undefined;
  let damage: string | undefined;
  let state = EMPTY_STATE;

  /**
   * Keeps a turn that wrote steps: the person's message as the turn sent
   * it, then its first `count` steps. A turn that joined the results before
   * it takes their place.
   */
  const keepSteps = (
    start: TurnStart,
    steps: readonly Step[],
    count: number,
  ): string | undefined => {
    const added = steps.slice(0, count).map((step) => step.message);
    const last = added.at(-1);
    if (last?.role === 'assistant' && toolRequestsOf(last.parts).length > 0) {
      return 'the kept steps of a turn end with requests that have no results';
    }
    const before = messages.at(-1);
    if (start.joins === true && before?.role !== 'user') {
      return 'a turn joins results that are not there';
    }
    // A conversation joins the results it ends with, every time: two
    // messages of the person in a row are never sent.
    if (start.joins !== true && before?.role === 'user') {
      return 'a turn does not join the results before it';
    }
    const told = start.pending ?? 0;
    const notes = start.notes ?? [];
    if (notes.slice(0, told).some((note, place) => note !== pending[place])) {
      return 'a turn tells waiting notes that were not waiting';
    }
    pending.splice(0, told);
    if (start.joins === true) {
      messages.pop();
      turnOf.pop();
    }
    const user = userMessage(start.joins === true ? before : undefined, notes, start.user);
    for (const message of [user, ...added]) {
      messages.push(message);
      turnOf.push(start.turn);
    }
    return undefined;
  };

  /**
   * The steps of a turn whose end does not say what was kept: a turn that
   * acted is kept whole, and a request that has no results is answered as
   * one whose outcome is not known.
   */
  const keepWhatActed = (start: TurnStart, steps: readonly Step[]): string | undefined => {
    const last = steps.at(-1)?.message;
    const asked = last?.role === 'assistant' ? toolRequestsOf(last.parts) : [];
    const acted = asked.length > 0 || steps.some((step) => step.message.role === 'user');
    if (!acted) {
      return undefined;
    }
    const answered: Step[] = [...steps];
    if (asked.length > 0) {
      answered.push({
        turn: start.turn,
        index: steps.length,
        message: {
          role: 'user',
          parts: asked.map((request) => ({
            kind: 'tool-result' as const,
            result: { requestKey: request.key, content: NOT_KNOWN_RESULT, failed: true },
          })),
        },
      });
    }
    return keepSteps(start, answered, answered.length);
  };

  /** Takes one line in, or says why it cannot be one of a session. */
  const take = ({ t, body }: JournalRecord): string | undefined => {
    if (t === 'header') {
      // The lines may come from anywhere, so the format is asked for here too.
      if (body.format !== JOURNAL_FORMAT) {
        return 'the header states another format than this code reads';
      }
      // What else a header holds, such as what the file continues, belongs
      // to the store that creates and lists files.
      if (typeof body.file !== 'string' || body.file === '') {
        return 'the header does not name its file';
      }
      file = body.file;
    } else if (t === 'turn-start') {
      const start = readTurnStart(body);
      if (typeof start === 'string') {
        return start;
      }
      open = start;
      turns.push({ start, steps: [] });
      display.push(
        known({ kind: 'user' as const, turn: start.turn, text: start.user, at: start.at }),
      );
      lastAt = later(lastAt, start.at);
    } else if (t === 'turn-end') {
      const ended = readTurnEnd(body);
      if (typeof ended === 'string') {
        return ended;
      }
      const last = turns.at(-1);
      if (open === undefined || last === undefined) {
        return 'a turn ends that did not start';
      }
      last.end = ended;
      const user = open.user;
      const started = open;
      open = undefined;
      const { steps } = last;
      if (ended.outcome !== 'not-saved' && (ended.kept !== undefined || steps.length > 0)) {
        if (ended.kept !== undefined && ended.kept > steps.length) {
          return 'a turn says it kept more steps than it wrote';
        }
        if (ended.kept === undefined && ended.outcome !== 'interrupted') {
          return 'a turn that wrote steps does not say how many were kept';
        }
        const kept =
          ended.kept === undefined
            ? keepWhatActed(started, steps)
            : ended.kept > 0
              ? keepSteps(started, steps, ended.kept)
              : undefined;
        if (kept !== undefined) {
          return kept;
        }
      }
      if (ended.outcome === 'not-saved' && steps.length > 0) {
        // Saving stopped inside the turn: what acted of it is kept, as of a
        // turn that never ended, since what a tool did stays done.
        const kept = keepWhatActed(started, steps);
        if (kept !== undefined) {
          return kept;
        }
      }
      if (ended.outcome === 'not-saved') {
        display.push({ kind: 'notice', turn: ended.turn, notice: 'not-saved', why: ended.why });
      } else {
        lastAt = later(lastAt, ended.at);
        const { elapsedMs, thinking } = ended;
        const lastStep = steps.at(-1)?.message;
        // Whether the reply the end speaks of was shown as a step already.
        const shownAsStep =
          lastStep?.role === 'assistant' &&
          toolRequestsOf(lastStep.parts).length === 0 &&
          display.at(-1)?.kind === 'reply' &&
          display.at(-1)?.turn === ended.turn;
        if (ended.outcome === 'reply' && shownAsStep) {
          // The steps were shown as they came: the end tells how the last one stopped.
          const shown = display.pop();
          if (shown?.kind === 'reply') {
            display.push(known({ ...shown, stopReason: ended.stopReason, elapsedMs }));
          }
        } else if (ended.outcome === 'reply') {
          if (ended.parts !== undefined) {
            if (
              started.notes !== undefined ||
              started.pending !== undefined ||
              started.joins !== undefined
            ) {
              return 'a turn kept whole by its reply tells notes or joins results';
            }
            if (messages.at(-1)?.role === 'user') {
              return 'a turn does not join the results before it';
            }
            messages.push(textMessage('user', user), { role: 'assistant', parts: ended.parts });
            turnOf.push(ended.turn, ended.turn);
          }
          display.push(
            known({
              kind: 'reply' as const,
              turn: ended.turn,
              text: ended.text,
              stopReason: ended.stopReason,
              elapsedMs,
              thinking,
            }),
          );
        } else {
          // What was written and thought before the turn broke off stays readable.
          const text = ended.text ?? '';
          const thought = thinking !== undefined && thinking.length > 0;
          if (!shownAsStep && (text !== '' || thought)) {
            display.push(
              known({
                kind: 'reply' as const,
                turn: ended.turn,
                text,
                thinking: thought ? thinking : undefined,
              }),
            );
          }
          display.push(
            ended.outcome === 'failed'
              ? known({ kind: 'error' as const, turn: ended.turn, failure: ended.kind, elapsedMs })
              : known({
                  kind: 'notice' as const,
                  turn: ended.turn,
                  notice:
                    ended.why === 'copied'
                      ? ('outcome-unknown' as const)
                      : ('interrupted' as const),
                  elapsedMs,
                }),
          );
        }
      }
      // An old size is never kept past a turn that gave none: the model or
      // its limit may have changed since it was counted.
      if (ended.outcome === 'reply') {
        context = ended.context ?? 'unavailable';
      } else if (context !== undefined) {
        context = 'unavailable';
      }
    } else if (t === 'step') {
      const step = readStep(body);
      if (typeof step === 'string') {
        return step;
      }
      const turn = turns.at(-1);
      if (open === undefined || turn === undefined || step.turn !== open.turn) {
        return 'a step stands outside the turn it belongs to';
      }
      if (step.index !== turn.steps.length) {
        return 'a step does not follow the one before it';
      }
      const before = turn.steps.at(-1)?.message;
      if (step.message.role !== (before?.role === 'assistant' ? 'user' : 'assistant')) {
        return 'the steps of a turn do not take turns between the model and the results';
      }
      if (step.message.role === 'assistant') {
        const keys = toolRequestsOf(step.message.parts).map((request) => request.key);
        if (new Set(keys).size !== keys.length) {
          return 'a reply asks for two tools under one name';
        }
      }
      if (before !== undefined) {
        const asked = before.role === 'assistant' ? toolRequestsOf(before.parts) : [];
        // A reply that asked for nothing is followed only by a note of iCode.
        if (
          before.role === 'assistant' &&
          asked.length === 0 &&
          !step.message.parts.every((part) => part.kind === 'text')
        ) {
          return 'a step follows a reply that asked for no tool';
        }
        const answered = step.message.parts.flatMap((part) =>
          part.kind === 'tool-result' ? [part.result.requestKey] : [],
        );
        if (
          step.message.role === 'user' &&
          (answered.length !== asked.length ||
            answered.some((key, place) => key !== asked[place]?.key))
        ) {
          return 'a step of results does not answer the requests before it, in their order';
        }
      }
      turn.steps.push(step);
      lastAt = later(lastAt, step.at);
      if (step.message.role === 'assistant') {
        let text = messageText(step.message);
        if (step.redrawn !== undefined) {
          const first = display.findIndex((entry) => entry.turn === step.turn);
          const shown = display.splice(first);
          text = placeRedrawn(
            step.redrawn,
            text,
            turn.steps.flatMap(({ message }) =>
              message.role === 'assistant' && message !== step.message
                ? [messageText(message)]
                : [],
            ),
            shown,
          );
          display.push(...shown);
        }
        const thought = step.thinking !== undefined && step.thinking.length > 0;
        if (text !== '' || thought) {
          display.push(
            known({
              kind: 'reply' as const,
              turn: step.turn,
              text,
              thinking: thought ? step.thinking : undefined,
            }),
          );
        }
      }
      for (const fact of step.tools ?? []) {
        display.push({ kind: 'tool', turn: step.turn, ...fact });
      }
      for (const part of step.message.parts) {
        if (part.kind === 'text' && part.sent !== undefined) {
          sentAt.set(part, display.length);
          display.push({ kind: 'sent', turn: step.turn, text: part.text });
        }
      }
    } else if (t === 'shortened') {
      const read = readShortened(body);
      if (typeof read === 'string') {
        return read;
      }
      const steps = turns.at(-1)?.steps ?? [];
      if (open === undefined || steps.at(-1)?.message.role === 'assistant') {
        return 'a conversation is made shorter where no request can follow';
      }
      // The person's message, which takes the place of results it joins, and
      // the steps after it: where they will stand once the turn is kept.
      shortening = {
        at: messages.length - (open.joins === true ? 1 : 0) + steps.length,
        lead: read.lead,
      };
      display.push({
        kind: 'tool',
        turn: read.turn,
        key: SHORTEN_STEP,
        name: SHORTEN_STEP,
        state: 'succeeded',
      });
    } else if (t === 'pending') {
      if (typeof body.text !== 'string' || body.text === '') {
        return 'a note to tell holds no text';
      }
      pending.push(body.text);
    } else if (t === 'note') {
      // A note is something an adapter remembers, and nothing else. A value
      // of nothing takes the note away.
      if (typeof body.key !== 'string' || body.key === '') {
        return 'a note has no key';
      }
      if (body.value === null) {
        memory.delete(body.key);
      } else if (typeof body.value === 'string') {
        memory.set(body.key, body.value);
      } else {
        return 'a note has no value';
      }
    } else if (t === 'text-only') {
      // It names the last turn that has ended, and so every reply so far.
      // Thinking is bound to all that came before it, so replies cannot go
      // as text up to some earlier turn while later ones keep their blocks.
      const ended = turns.length - (open === undefined ? 1 : 2);
      if (ended < 0 || body.through !== ended) {
        return 'a line sends turns as text and does not name the last turn that ended';
      }
      textOnlyThrough = ended;
    } else if (t === 'stopped') {
      if (!(SAVING_STOPPED as readonly unknown[]).includes(body.why)) {
        return 'a line says saving stopped and not why';
      }
      end = { kind: 'stopped', why: body.why as SavingStopped };
    } else if (t === 'sealed') {
      end = { kind: 'sealed' };
    }
    // A cut is the journal's own record and holds nothing of the session.
    return undefined;
  };

  for (const record of records) {
    const after = advance(state, record);
    damage = typeof after === 'string' ? after : take(record);
    if (damage !== undefined || typeof after === 'string') {
      break;
    }
    state = after;
  }
  if (file === undefined) {
    return damage ?? 'there is no header';
  }
  // What became of the messages that were kept, also in what came after them.
  const whole = turns.flatMap(({ start, steps }) => [
    userMessage(undefined, start.notes ?? [], start.user),
    ...steps.map((step) => step.message),
  ]);
  const waiting = userMessage(undefined, pending, '');
  for (const [part, state] of keptIn([...whole, waiting])) {
    const at = sentAt.get(part);
    const shown = at === undefined ? undefined : display[at];
    if (at !== undefined && shown?.kind === 'sent') {
      display[at] = { ...shown, state };
    }
  }
  const unended = open;
  const ending = end;
  if (unended !== undefined && context !== undefined) {
    context = 'unavailable';
  }
  if (unended !== undefined && damage === undefined) {
    // What it did is not taken back by its having no end: a turn that acted
    // is given to the model with every request answered.
    const steps = turns.at(-1)?.steps ?? [];
    damage = keepWhatActed(unended, steps);
  }
  if (shortening !== undefined && shortening.at > messages.length) {
    damage ??= 'a conversation was made shorter after steps that were not kept';
  }
  if (unended !== undefined) {
    // A turn with no end. After a line that said saving stopped, its outcome
    // was not saved. Otherwise the file does not say what became of it.
    display.push(
      ending?.kind === 'stopped'
        ? { kind: 'notice', turn: unended.turn, notice: 'not-saved', why: ending.why }
        : { kind: 'notice', turn: unended.turn, notice: 'open' },
    );
  }
  return known({
    file,
    messages,
    turnOf,
    pending,
    memory,
    shortening,
    textOnlyThrough,
    display,
    turns,
    open: unended,
    context,
    lastAt,
    end: ending,
    damage,
  });
}

/**
 * The conversation as it goes to the model: the kept turns, with the replies
 * of the turns up to `textOnlyThrough` reduced to their text. Nothing in the
 * session is changed by this; it shapes one request.
 */
export function messagesForRequest(reading: SessionReading): readonly ChatMessage[] {
  const through = reading.textOnlyThrough;
  if (through === undefined) {
    return reading.messages;
  }
  return reading.messages.map((message, index) => {
    const turn = reading.turnOf[index];
    return message.role === 'assistant' && turn !== undefined && turn <= through
      ? asText(message)
      : message;
  });
}

/**
 * A reply as its text, for a model that did not write it: the text in one
 * part, then its tool requests, each without the provider's own block, so
 * that every result that follows still has its request. Blocks only one
 * provider reads, such as its thinking, are left out.
 */
function asText(message: ChatMessage): ChatMessage {
  const requests = toolRequestsOf(message.parts);
  if (requests.length === 0) {
    return textMessage('assistant', messageText(message));
  }
  const text = messageText(message);
  return {
    role: 'assistant',
    parts: [
      ...(text === '' ? [] : [{ kind: 'text' as const, text }]),
      ...requests.map((request) => ({ kind: 'tool-request' as const, request })),
    ],
  };
}
