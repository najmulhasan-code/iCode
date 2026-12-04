import {
  type ContextSize,
  MAX_ELAPSED_MS,
  type StopReason,
  type ThinkingNote,
  type TokenUsage,
} from '@icode/protocol';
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
// person wrote, the replies with the provider's own blocks, and the address
// the requests went to, whose host and path may themselves be private. It
// never holds a key or a header. Of what is rebuilt here only the display
// may leave the core: the provider's blocks stay in it.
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
export const SAVING_STOPPED = ['setting', 'too-large'] as const;
/**
 * `setting`: the person turned saving off. `too-large`: a line did not fit
 * in a line. A write that fails leaves no line at all, since no line can be
 * written after it: a file may end without saying how.
 */
export type SavingStopped = (typeof SAVING_STOPPED)[number];

/** How a turn ended. */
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

const STOP_REASON_NAMES: readonly string[] = ['end', 'max_tokens', 'refusal', 'cancelled'];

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
  return { turn: body.turn, user: body.user, request, ...timed };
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
    return source === undefined
      ? { kind: 'text', text: value.text }
      : { kind: 'text', text: value.text, source };
  }
  if (value.kind === 'provider' && source !== undefined) {
    return { kind: 'provider', source };
  }
  return 'a part of a reply is of no known kind';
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
      ...known({ text: body.text }),
      ...measured,
    };
  }
  if (typeof body.text !== 'string') {
    return 'a turn ends without the text that was written';
  }
  if (body.outcome === 'failed') {
    return typeof body.kind === 'string' && body.kind !== ''
      ? { turn, outcome: 'failed', kind: body.kind, text: body.text, ...measured }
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
  if (body.parts !== undefined) {
    const read = readParts(body.parts, stopReason, body.text);
    if (typeof read === 'string') {
      return read;
    }
    parts = read;
  } else if (stopReason === 'cancelled' && body.text.trim() !== '') {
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
    (parts === undefined || stopReason === 'cancelled' || body.rerouted === true)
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
    };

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
  /** The number of the turn each pair of messages came from. */
  readonly keptTurns: readonly number[];
  /** What the adapters remember about the conversation, each key as last written. */
  readonly memory: ReadonlyMap<string, string>;
  /** The turns up to this one go to the model as their text only. */
  readonly textOnlyThrough?: number;
  /** What a person is shown. */
  readonly display: readonly DisplayEntry[];
  /** Every turn as it was recorded, so that nothing recorded is out of reach. */
  readonly turns: readonly { readonly start: TurnStart; readonly end?: TurnEnd }[];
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
  const keptTurns: number[] = [];
  const memory = new Map<string, string>();
  const display: DisplayEntry[] = [];
  const turns: { start: TurnStart; end?: TurnEnd }[] = [];
  let file: string | undefined;
  let textOnlyThrough: number | undefined;
  let open: TurnStart | undefined;
  let end: SessionEnd | undefined;
  let context: ContextSize | 'unavailable' | undefined;
  let lastAt: number | undefined;
  let damage: string | undefined;
  let state = EMPTY_STATE;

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
      turns.push({ start });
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
      open = undefined;
      if (ended.outcome === 'not-saved') {
        display.push({ kind: 'notice', turn: ended.turn, notice: 'not-saved', why: ended.why });
      } else {
        lastAt = later(lastAt, ended.at);
        const { elapsedMs, thinking } = ended;
        if (ended.outcome === 'reply') {
          if (ended.parts !== undefined) {
            messages.push(textMessage('user', user), { role: 'assistant', parts: ended.parts });
            keptTurns.push(ended.turn);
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
          if (text !== '' || thought) {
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
  const unended = open;
  const ending = end;
  if (unended !== undefined && context !== undefined) {
    context = 'unavailable';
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
    keptTurns,
    memory,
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
    const turn = reading.keptTurns[Math.floor(index / 2)];
    return message.role === 'assistant' && turn !== undefined && turn <= through
      ? textMessage('assistant', messageText(message))
      : message;
  });
}
