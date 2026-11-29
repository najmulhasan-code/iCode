import type { ContextSize, StopReason, ThinkingNote, TokenUsage } from '@icode/protocol';
import type { JournalRecord } from './journal.js';
import { type ChatMessage, type MessagePart, messageText, textMessage } from './model.js';

// What the lines of a session's journal hold, in format 1, and how a session
// is rebuilt from them. Two things are rebuilt, and they differ on purpose:
// the conversation the model gets, which holds only the turns that were kept,
// and what a person is shown, which holds every turn.
//
// Nothing here reads or writes a file. The order of lines and their check
// values are the journal's business; this module checks what each line holds.

/**
 * What was asked of whom, for one turn. It holds nothing secret: no key and
 * no header. `builder` is the version of the adapter's way of building a
 * request from a conversation. A request is always built the current way;
 * the recorded number tells when that way has changed since.
 */
export interface RequestDescription {
  readonly adapter: string;
  readonly builder: number;
  /** The written form of the address, for an adapter that has one. */
  readonly endpoint?: string;
  /** The model asked for. */
  readonly model?: string;
  /** The settings that shape the request, such as thinking. */
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface TurnStart {
  readonly turn: number;
  /** What the person wrote, exactly. */
  readonly user: string;
  readonly request: RequestDescription;
}

/** What the core measured and counted for a turn, each part known or left out. */
interface Measured {
  readonly elapsedMs?: number;
  readonly thinking?: readonly ThinkingNote[];
}

/** How a turn ended. */
export type TurnEnd =
  /**
   * The model answered. `text` is what was written to the person. `kept` says
   * whether the conversation keeps the turn; when it does, `parts` is the
   * reply as the model must get it back, with the provider's blocks.
   */
  | ({
      readonly turn: number;
      readonly outcome: 'reply';
      readonly stopReason: StopReason;
      readonly text: string;
      readonly kept: boolean;
      readonly parts?: readonly MessagePart[];
      readonly usage?: TokenUsage;
      readonly context?: ContextSize;
      /** The model that answered. */
      readonly model?: string;
      /** Set when another model than the one asked for wrote the reply or part of it. */
      readonly rerouted?: true;
    } & Measured)
  /** The request failed. `message` is the words shown for it; `text` is what was written before. */
  | ({
      readonly turn: number;
      readonly outcome: 'failed';
      readonly kind: string;
      readonly message: string;
      readonly text: string;
    } & Measured)
  /**
   * No outcome is known. `stopped`: the core stopped while the turn ran, so a
   * reply may have been produced and charged. `copied`: the turn was open in
   * a file this one continues, whose writer may still be running it.
   */
  | {
      readonly turn: number;
      readonly outcome: 'interrupted';
      readonly why: 'stopped' | 'copied';
    };

/** Why nothing after a line was saved. */
export const STOP_REASONS = ['setting', 'write-failed', 'too-large'] as const;
export type SavingStopped = (typeof STOP_REASONS)[number];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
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

/** The body of the line that starts a turn. */
export function turnStartBody(start: TurnStart): Record<string, unknown> {
  return { turn: start.turn, user: start.user, request: known({ ...start.request }) };
}

/** The body of the line that ends a turn. */
export function turnEndBody(end: TurnEnd): Record<string, unknown> {
  return known({ ...end });
}

const STOP_REASON_NAMES: readonly string[] = ['end', 'max_tokens', 'refusal', 'cancelled'];

function readRequest(value: unknown): RequestDescription | string {
  if (!isObject(value) || typeof value.adapter !== 'string' || !isCount(value.builder)) {
    return 'a request names no adapter or no version of building';
  }
  if (value.endpoint !== undefined && typeof value.endpoint !== 'string') {
    return 'the address of a request is not text';
  }
  if (value.model !== undefined && typeof value.model !== 'string') {
    return 'the model of a request is not text';
  }
  if (value.settings !== undefined && !isObject(value.settings)) {
    return 'the settings of a request are not an object';
  }
  return known({
    adapter: value.adapter,
    builder: value.builder,
    endpoint: value.endpoint,
    model: value.model,
    settings: value.settings,
  });
}

/** Reads the body of a line that starts a turn, or says why it is not one. */
export function readTurnStart(body: Readonly<Record<string, unknown>>): TurnStart | string {
  if (!isCount(body.turn) || typeof body.user !== 'string') {
    return 'a turn starts without its number or its text';
  }
  const request = readRequest(body.request);
  return typeof request === 'string' ? request : { turn: body.turn, user: body.user, request };
}

function readPart(value: unknown): MessagePart | string {
  if (!isObject(value)) {
    return 'a part of a reply is not an object';
  }
  let source: MessagePart['source'];
  if (value.source !== undefined) {
    const from = value.source;
    if (!isObject(from) || typeof from.adapter !== 'string' || typeof from.endpoint !== 'string') {
      return 'a part of a reply does not say where it came from';
    }
    if (from.model !== undefined && typeof from.model !== 'string') {
      return 'the model of a part of a reply is not text';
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

function readMeasured(body: Readonly<Record<string, unknown>>): Measured | string {
  if (body.elapsedMs !== undefined && !isCount(body.elapsedMs)) {
    return 'the time of a turn is not a count';
  }
  let thinking: ThinkingNote[] | undefined;
  if (body.thinking !== undefined) {
    if (!Array.isArray(body.thinking)) {
      return 'the thinking of a turn is not a list';
    }
    thinking = [];
    for (const note of body.thinking as unknown[]) {
      if (!isObject(note) || typeof note.summary !== 'string' || !isCount(note.elapsedMs)) {
        return 'a stretch of thinking has no summary or no time';
      }
      thinking.push({ summary: note.summary, elapsedMs: note.elapsedMs });
    }
  }
  return known({ elapsedMs: body.elapsedMs, thinking });
}

function readCounts(
  body: Readonly<Record<string, unknown>>,
): { usage?: TokenUsage; context?: ContextSize } | string {
  let usage: TokenUsage | undefined;
  if (body.usage !== undefined) {
    const counted = body.usage;
    if (!isObject(counted) || !isCount(counted.inputTokens) || !isCount(counted.outputTokens)) {
      return 'the counts of a turn are not counts';
    }
    const { cacheReadTokens, cacheWriteTokens } = counted;
    if (cacheReadTokens !== undefined && !isCount(cacheReadTokens)) {
      return 'a cache count of a turn is not a count';
    }
    if (cacheWriteTokens !== undefined && !isCount(cacheWriteTokens)) {
      return 'a cache count of a turn is not a count';
    }
    usage = known({
      inputTokens: counted.inputTokens,
      outputTokens: counted.outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    });
  }
  let context: ContextSize | undefined;
  if (body.context !== undefined) {
    const size = body.context;
    if (!isObject(size) || !isCount(size.usedTokens)) {
      return 'the context size of a turn is not a count';
    }
    if (size.limitTokens !== undefined && !isCount(size.limitTokens)) {
      return 'the context limit of a turn is not a count';
    }
    context = known({ usedTokens: size.usedTokens, limitTokens: size.limitTokens });
  }
  return known({ usage, context });
}

/** Reads the body of a line that ends a turn, or says why it is not one. */
export function readTurnEnd(body: Readonly<Record<string, unknown>>): TurnEnd | string {
  const { turn } = body;
  if (!isCount(turn)) {
    return 'a turn ends without its number';
  }
  if (body.outcome === 'interrupted') {
    return body.why === 'stopped' || body.why === 'copied'
      ? { turn, outcome: 'interrupted', why: body.why }
      : 'an interrupted turn does not say why';
  }
  const measured = readMeasured(body);
  if (typeof measured === 'string') {
    return measured;
  }
  if (typeof body.text !== 'string') {
    return 'a turn ends without the text that was written';
  }
  if (body.outcome === 'failed') {
    return typeof body.kind === 'string' && typeof body.message === 'string'
      ? {
          turn,
          outcome: 'failed',
          kind: body.kind,
          message: body.message,
          text: body.text,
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
  if (typeof body.kept !== 'boolean') {
    return 'a reply does not say whether the conversation keeps it';
  }
  // A kept reply holds what the model must get back, and only a kept one does.
  if (body.kept !== (body.parts !== undefined)) {
    return body.kept ? 'a kept reply holds no parts' : 'a reply that is not kept holds parts';
  }
  let parts: MessagePart[] | undefined;
  if (body.parts !== undefined) {
    if (!Array.isArray(body.parts)) {
      return 'the parts of a reply are not a list';
    }
    parts = [];
    for (const value of body.parts as unknown[]) {
      const part = readPart(value);
      if (typeof part === 'string') {
        return part;
      }
      parts.push(part);
    }
    // The conversation keeps a turn only when its reply holds text, so a
    // list without parts is refused here too.
    if (messageText({ role: 'assistant', parts }).trim() === '') {
      return 'a kept reply holds no text';
    }
  }
  if (body.model !== undefined && typeof body.model !== 'string') {
    return 'the model that answered is not text';
  }
  if (body.rerouted !== undefined && body.rerouted !== true) {
    return 'a reply says in an unknown way that another model answered';
  }
  const counts = readCounts(body);
  if (typeof counts === 'string') {
    return counts;
  }
  return known({
    turn,
    outcome: 'reply' as const,
    stopReason: body.stopReason as StopReason,
    text: body.text,
    kept: body.kept,
    parts,
    model: body.model,
    rerouted: body.rerouted === true ? (true as const) : undefined,
    ...counts,
    ...measured,
  });
}

/** One thing a session shows, in order. Every turn is shown, kept or not. */
export type DisplayEntry =
  | { readonly kind: 'user'; readonly turn: number; readonly text: string }
  /** What the model wrote. Without a stop reason it is what was written before a failure. */
  | ({
      readonly kind: 'reply';
      readonly turn: number;
      readonly text: string;
      readonly stopReason?: StopReason;
    } & Measured)
  | {
      readonly kind: 'error';
      readonly turn: number;
      readonly text: string;
      readonly elapsedMs?: number;
    }
  /**
   * `interrupted`: the core stopped while the turn ran; a reply may have been
   * produced and charged, and was not saved. `outcome-unknown`: the turn was
   * open in the file this one continues, whose writer may still be running it.
   */
  | {
      readonly kind: 'notice';
      readonly turn: number;
      readonly notice: 'interrupted' | 'outcome-unknown';
    }
  /** The turn has no end in the file, because saving had stopped for this reason. */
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
  readonly end?: SessionEnd;
}

/**
 * Rebuilds a session from the valid part of its journal. The answer is a
 * reason in words when a line does not hold what its kind must hold: such a
 * file is damaged, though every line is well written and chained.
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
  for (const { t, body } of records) {
    if (t === 'header') {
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
      display.push({ kind: 'user', turn: start.turn, text: start.user });
    } else if (t === 'turn-end') {
      const ended = readTurnEnd(body);
      if (typeof ended === 'string') {
        return ended;
      }
      const last = turns.at(-1);
      // The journal lets a turn end only as the open one, so this cannot be.
      if (open === undefined || last === undefined || ended.turn !== open.turn) {
        return 'a turn ends that is not the open one';
      }
      last.end = ended;
      if (ended.outcome === 'reply') {
        if (ended.parts !== undefined) {
          messages.push(textMessage('user', open.user), { role: 'assistant', parts: ended.parts });
          keptTurns.push(ended.turn);
        }
        display.push(
          known({
            kind: 'reply' as const,
            turn: ended.turn,
            text: ended.text,
            stopReason: ended.stopReason,
            elapsedMs: ended.elapsedMs,
            thinking: ended.thinking,
          }),
        );
      } else if (ended.outcome === 'failed') {
        // What was written and thought before the failure stays readable.
        if (ended.text !== '' || ended.thinking !== undefined) {
          display.push(
            known({
              kind: 'reply' as const,
              turn: ended.turn,
              text: ended.text,
              thinking: ended.thinking,
            }),
          );
        }
        display.push(
          known({
            kind: 'error' as const,
            turn: ended.turn,
            text: ended.message,
            elapsedMs: ended.elapsedMs,
          }),
        );
      } else {
        display.push({
          kind: 'notice',
          turn: ended.turn,
          notice: ended.why === 'copied' ? 'outcome-unknown' : 'interrupted',
        });
      }
      open = undefined;
    } else if (t === 'note') {
      if (typeof body.key !== 'string' || typeof body.value !== 'string') {
        return 'a note has no key or no value';
      }
      memory.set(body.key, body.value);
    } else if (t === 'text-only') {
      // Only turns that have started, and never back to an earlier one.
      if (!isCount(body.through) || body.through >= turns.length) {
        return 'a line sends turns as text that have not started';
      }
      if (textOnlyThrough !== undefined && body.through < textOnlyThrough) {
        return 'a line takes back that turns are sent as text';
      }
      textOnlyThrough = body.through;
    } else if (t === 'stopped') {
      if (!(STOP_REASONS as readonly unknown[]).includes(body.why)) {
        return 'a line says saving stopped and not why';
      }
      end = { kind: 'stopped', why: body.why as SavingStopped };
    } else if (t === 'sealed') {
      end = { kind: 'sealed' };
    }
    // A cut is the journal's own record and holds nothing of the session.
  }
  if (open !== undefined) {
    // A turn with no end. If saving had stopped, its outcome was simply not
    // saved; otherwise the core stopped while it ran.
    display.push(
      end?.kind === 'stopped'
        ? { kind: 'notice', turn: open.turn, notice: 'not-saved', why: end.why }
        : { kind: 'notice', turn: open.turn, notice: 'interrupted' },
    );
  }
  if (file === undefined) {
    return 'there is no header';
  }
  return known({ file, messages, keptTurns, memory, textOnlyThrough, display, turns, open, end });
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

/**
 * Whether a session can be gone on with. One whose saving stopped is not
 * known to its end, and can be read and not continued. A sealed file, or one
 * with a turn left open, can: the open turn is closed where it is continued.
 */
export function canContinue(reading: SessionReading): boolean {
  return reading.end?.kind !== 'stopped';
}
