import {
  type ContextSize,
  type ImageRef,
  MAX_ELAPSED_MS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_TOOL_WORDS,
  type StopReason,
  TOOL_STATES,
  type ThinkingNote,
  type TokenUsage,
  type ToolState,
  isImageRefs,
} from '@icode/protocol';
import { endpointId } from '../providers/endpoint.js';
import { jsonSnapshot } from './journal.js';
import {
  type ChatMessage,
  type MessagePart,
  type ProviderBlock,
  checkedUsage,
  messageText,
  sourceOf,
} from '../providers/model.js';
import {
  type ChangedFile,
  type ChangedFiles,
  FILE_CHANGES,
  type FileChange,
  type ToolRequest,
} from '../tools/tools.js';

// What the lines of a session's journal hold, in format 1: how the body of
// each line is written, and how it is checked when it is read.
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
// private as the project it came from.
//
// An image stands in a line by its name, its kind and its size. Its bytes are in
// a file of their own beside the chat. A reader that does not know the member
// reads the words of the message all the same.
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
 * whether the request is cached, and whether the model thinks are asked anew
 * when a session is rebuilt. None of it is saved here, where a key could come
 * along with it.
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
export interface Timed {
  readonly at?: number;
}

export interface TurnStart extends Timed {
  readonly turn: number;
  /** What the person wrote, exactly. */
  readonly user: string;
  readonly images?: readonly ImageRef[];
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
 * results of the tools that reply asked for, or a note of iCode that asks for a
 * correction. Written the moment it is complete, so that a turn is on disk up
 * to its last whole step.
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

export interface Measured {
  readonly elapsedMs?: number;
  readonly thinking?: readonly ThinkingNote[];
}

/**
 * The kind of a failure that did not come from the model. A failure of the
 * model is named by the kind its adapter gives. A reader takes any kind, as
 * a client does, and words the ones it knows.
 */
export const INTERNAL_FAILURE = 'internal';

export const SAVING_STOPPED = ['setting', 'too-large', 'full', 'failed'] as const;
/**
 * `setting`: the person turned saving off. `too-large`: a line, or the chat
 * with it, was larger than may be stored. `full`: the disk is full. `failed`: a
 * write was refused in any other way. After a failure of the disk no line can
 * be written, so a file may end without saying how.
 */
export type SavingStopped = (typeof SAVING_STOPPED)[number];

/**
 * How a turn ended. `kept`, on a turn that wrote steps, is how many of its
 * steps the conversation kept: 0 when it kept none of the turn. Such a turn
 * holds no `parts`: its steps are the reply.
 */
export type TurnEnd =
  /**
   * The model answered. `text` is what was written to the person. A turn
   * without steps is kept exactly when `parts` is there: the reply as the model
   * must get it back, in order, with the provider's blocks. A reply that was
   * declined is never kept. One that was stopped is kept as its text alone, so
   * that no unfinished block goes back.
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
      /** Set when the provider refused images, and the reply was written without them. */
      readonly imagesRefused?: true;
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
export function known<T extends Record<string, unknown>>(value: T): Known<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, member]) => member !== undefined),
  ) as Known<T>;
}

const NOT_THE_WRITTEN_FORM = 'an address is not written as an address is written';

/**
 * The body as a journal will hold it: what the reader makes of what was given,
 * and nothing else. So nothing is written that would make its file unreadable
 * later.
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
 * @throws SessionRecordError when it would not be read back, or holds an
 *   address that is not in its one written form.
 */
export function turnStartBody(start: TurnStart): Readonly<Record<string, unknown>> {
  return checkedBody(start, readTurnStart, (read) => [read.request.endpoint]);
}

/**
 * @throws SessionRecordError when it would not be read back, or holds an
 *   address that is not in its one written form.
 */
export function turnEndBody(end: TurnEnd): Readonly<Record<string, unknown>> {
  return checkedBody(end, readTurnEnd, (read) =>
    read.outcome === 'reply' ? (read.parts ?? []).map((part) => sourceOf(part)?.endpoint) : [],
  );
}

/**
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

export function readShortened(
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

export function readTurnStart(body: Readonly<Record<string, unknown>>): TurnStart | string {
  if (!isCount(body.turn)) {
    return 'a turn starts without its number';
  }
  const images = readImages(body.images);
  if (typeof images === 'string') {
    return images;
  }
  // As the protocol refuses a message with neither text nor an image.
  if (typeof body.user !== 'string' || (body.user.trim() === '' && images === undefined)) {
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
    images,
    request,
    notes,
    pending: body.pending === 0 ? undefined : body.pending,
    joins: body.joins === true ? (true as const) : undefined,
    ...timed,
  });
}

/** The images of a message as a line names them. What else a line says of one is left out. */
function readImages(value: unknown): readonly ImageRef[] | undefined | string {
  if (value === undefined) {
    return undefined;
  }
  return isImageRefs(value)
    ? value.map(({ id, type, width, height, size }) => ({ id, type, width, height, size }))
    : 'the images of a message are not named as images are';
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
      const images = readImages(value.images);
      if (typeof images === 'string') {
        return images;
      }
      return isCount(sent) && source === undefined
        ? { kind: 'text', text: value.text, sent, ...known({ before, images }) }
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
    const { said, agreed, stopped } = result;
    if (
      (said !== undefined && typeof said !== 'string') ||
      (agreed !== undefined && (agreed !== true || said === undefined)) ||
      (stopped !== undefined && (stopped !== true || said === undefined))
    ) {
      return 'what the person said about a tool request is no text';
    }
    const images = readImages(result.images);
    if (typeof images === 'string') {
      return images;
    }
    const changed = readChangedFiles(result.changed);
    if (typeof changed === 'string') {
      return changed;
    }
    return {
      kind: 'tool-result',
      result: {
        requestKey: result.requestKey,
        content: result.content,
        ...known({ images }),
        failed: result.failed,
        ...(said === undefined ? {} : { said }),
        ...(agreed === undefined ? {} : { agreed }),
        ...(stopped === undefined ? {} : { stopped }),
        ...(changed === undefined ? {} : { changed }),
      },
    };
  }
  return 'a part of a reply is of no known kind';
}

/** Chats saved before this was kept have none. */
function readChangedFiles(value: unknown): ChangedFiles | undefined | string {
  if (value === undefined) {
    return undefined;
  }
  const isFile = (file: unknown): file is ChangedFile =>
    isObject(file) &&
    typeof file.path === 'string' &&
    FILE_CHANGES.includes(file.how as FileChange);
  return isObject(value) &&
    Array.isArray(value.files) &&
    value.files.every(isFile) &&
    (value.more === undefined || isCount(value.more))
    ? {
        files: value.files.map(({ path, how }) => ({ path, how })),
        ...(value.more === undefined ? {} : { more: value.more }),
      }
    : 'the files a tool changed are not a list of files';
}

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
 * What a step holds on its own is checked here; how it follows the steps before
 * it is checked where a session is read.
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
  if (body.imagesRefused !== undefined && body.imagesRefused !== true) {
    return 'a reply says in an unknown way that images were refused';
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
    imagesRefused: body.imagesRefused === true ? (true as const) : undefined,
    kept,
    ...counts,
    ...measured,
  });
}
