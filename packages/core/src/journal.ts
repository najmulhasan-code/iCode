import { createHash } from 'node:crypto';
import { types } from 'node:util';

// A journal is a file that only grows by whole lines. Each line records one
// thing that happened in a session. This module knows how a line is written
// and checked, in which order lines may follow each other, and how a line is
// made to reach the disk. It does not know what the lines mean, where the
// file lives, or who may open it.
//
// One rule comes from outside and is not checked here: a journal has one
// writer. Only the process that created a file may open it for writing.

/** The version of the format this code writes and reads. */
export const JOURNAL_FORMAT = 1;

/** No line may be longer than this, its line feed included. A line is read into memory whole. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;

/** The kinds of line of format 1. */
export const JOURNAL_KINDS = [
  'header',
  'turn-start',
  'turn-end',
  'note',
  'step',
  'shortened',
  'pending',
  'text-only',
  'cut',
  'stopped',
  'sealed',
] as const;

export type JournalKind = (typeof JOURNAL_KINDS)[number];

/** A line to be added: its kind and what it holds. */
export type JournalLine = readonly [kind: JournalKind, body: Readonly<Record<string, unknown>>];

/** One line of a journal: its place, its kind, and what it holds. */
export interface JournalRecord {
  /** The place of the line in the file, counted from zero without gaps. */
  readonly seq: number;
  readonly t: JournalKind;
  readonly body: Readonly<Record<string, unknown>>;
}

/** What has been read so far, as far as it decides what may come next. */
export interface JournalState {
  /** The number the next line must have. */
  readonly next: number;
  /** The check value of the last line. Empty before the first. */
  readonly sum: string;
  /** How many turns have started. A turn's number is its place among them, from zero. */
  readonly turns: number;
  /** The number of the turn that has started and not ended. */
  readonly openTurn: number | undefined;
  /**
   * Set once a line allows nothing after it: one that says saving stopped, or
   * one that seals the file. It does not tell the two apart, and only the
   * first says anything about the chat: the kind of the last line does.
   */
  readonly final: boolean;
}

export const EMPTY_STATE: JournalState = {
  next: 0,
  sum: '',
  turns: 0,
  openTurn: undefined,
  final: false,
};

const LINE_FEED = 0x0a;
const SUM_LENGTH = 16;
const encoder = new TextEncoder();
// Strict, and keeping a byte order mark as a character: nothing is dropped unseen.
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The check value of a line: the first sixteen hexadecimal digits of the
 * SHA-256 of the check value of the line before, followed by the line's own
 * bytes without its check value. It chains every line to all lines before it.
 */
function checkValue(previous: string, base: string): string {
  return createHash('sha256')
    .update(previous, 'utf8')
    .update(base, 'utf8')
    .digest('hex')
    .slice(0, SUM_LENGTH);
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** How deep the content of a line may be nested: lists and objects inside one another. */
export const MAX_NESTING = 64;

/**
 * The description of a member that holds a value. It inherits nothing, so
 * nothing that was added to every object can turn it into something else.
 */
function ownData(value: unknown): PropertyDescriptor {
  return Object.assign(Object.create(null) as PropertyDescriptor, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** The member of an object itself, never one it inherits. */
function own(body: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(body, key) ? body[key] : undefined;
}

/**
 * A copy of a value as JSON keeps it, or nothing when JSON would not keep
 * it. The copy shares nothing with the value and cannot be changed, so what
 * is checked, what is written and what is given back are the same thing,
 * whatever the caller does with its own object meanwhile.
 *
 * Kept: text, finite numbers, true, false, nothing, lists of such without
 * gaps, and plain objects of such, nested no deeper than `MAX_NESTING`.
 * Minus zero is kept as zero, which is how JSON writes it.
 *
 * Left out, as JSON leaves it out: a member of an object that is undefined,
 * is not enumerable, or is named by a symbol.
 *
 * Refused: a proxy; a date or any object or list of a class, also a plain
 * one made in another realm; a number that is not finite; a gap or an
 * undefined in a list; a list that holds anything beside its items, as the
 * result of a search with a regular expression does; a member or an item
 * that is computed when it is read; a function, which is also how an object
 * would write itself to JSON in its own way; and anything nested deeper
 * than the limit, which a value that holds itself always is.
 *
 * So this is a narrow kind of data, and narrower than what JavaScript calls
 * an object or a list. Whoever has more picks out what is to be kept.
 *
 * Nothing of the value is run. A proxy is refused before anything is asked
 * of it, since asking runs its handler, which could do anything, also to
 * the journal that is taking the copy. Members and items are taken from
 * their descriptions, and a computed one is refused unread. Every member
 * and item is defined as the copy's own, whatever its name, so nothing that
 * objects or lists inherit decides what the copy holds. A member named
 * `__proto__` is data like any other, and assigning it would change what
 * the copy inherits and lose the member.
 */
export function jsonSnapshot(value: unknown, depth = 0): { readonly value: unknown } | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { value };
  }
  if (typeof value === 'number') {
    // Adding zero turns minus zero into zero and changes no other number.
    return Number.isFinite(value) ? { value: value + 0 } : undefined;
  }
  if (typeof value !== 'object' || depth > MAX_NESTING || types.isProxy(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    // A plain list holds its items and its length, and nothing else. A
    // member beside them would be left out without a word, and could be the
    // list's own way of writing itself to JSON. Counting the keys takes time
    // on a list of millions of items, which a line does not hold.
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== value.length + 1
    ) {
      return undefined;
    }
    const copy: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      // A gap has no description, and an item that is computed has no value
      // in its description and is not read. Both come out as undefined here,
      // which a list may not hold: JSON would write it as null.
      const described = Object.getOwnPropertyDescriptor(value, index);
      const item = jsonSnapshot(
        described !== undefined && Object.hasOwn(described, 'value') ? described.value : undefined,
        depth + 1,
      );
      if (item === undefined) {
        return undefined;
      }
      Object.defineProperty(copy, index, ownData(item.value));
    }
    return { value: Object.freeze(copy) };
  }
  const kind: unknown = Object.getPrototypeOf(value);
  if (kind !== Object.prototype && kind !== null) {
    return undefined;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, described] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (described.enumerable !== true) {
      continue;
    }
    // Read once, here, from the description: a member that is computed could
    // give one answer to the check and another to the writer.
    if (!Object.hasOwn(described, 'value')) {
      return undefined;
    }
    const member: unknown = described.value;
    if (member === undefined) {
      continue;
    }
    const kept = jsonSnapshot(member, depth + 1);
    if (kept === undefined) {
      return undefined;
    }
    Object.defineProperty(copy, key, ownData(kept.value));
  }
  return { value: Object.freeze(copy) };
}

/**
 * Whether a line may stand where it would, and the state after it. The
 * answer is a reason in words when it may not.
 *
 * The whole of it:
 *
 * - Lines are numbered from zero without gaps.
 * - The first line is the header, and no other line is one. It states the format.
 * - Turns are numbered from zero in the order they start, so no two turns
 *   share a number. A turn starts only when none is open, and ends only when
 *   it is the open one, so it ends once.
 * - A step, and a line that says the conversation was made shorter for the
 *   model, stand inside the turn they belong to.
 * - A note, a line that says turns go as text, and a cut may stand anywhere
 *   after the header, also while a turn is open.
 * - A line that says saving stopped, and a line that seals the file, may
 *   stand anywhere after the header. Nothing follows either. A turn that was
 *   open then stays open in this file for good.
 */
export function advance(state: JournalState, record: JournalRecord): JournalState | string {
  const { seq, t, body } = record;
  if (seq !== state.next) {
    return `line ${String(state.next)} is numbered ${String(seq)}`;
  }
  // A record may be handed over by anything, not only by the reader of a file.
  if (!(JOURNAL_KINDS as readonly unknown[]).includes(t)) {
    return 'a line is of an unknown kind';
  }
  if (state.final) {
    return 'a line follows the last line a file may have';
  }
  if ((seq === 0) !== (t === 'header')) {
    return seq === 0 ? 'the first line is not a header' : 'a header is not the first line';
  }
  let openTurn = state.openTurn;
  let turns = state.turns;
  if (t === 'header') {
    const format = own(body, 'format');
    if (!isCount(format) || format < 1) {
      return 'the header states no format';
    }
  } else if (t === 'turn-start') {
    if (openTurn !== undefined) {
      return 'a turn starts while another is open';
    }
    if (own(body, 'turn') !== turns) {
      return 'a turn starts without its number, which is the next';
    }
    openTurn = turns;
    turns += 1;
  } else if (t === 'turn-end') {
    if (openTurn === undefined) {
      return 'a turn ends that did not start';
    }
    if (own(body, 'turn') !== openTurn) {
      return 'a turn ends that is not the open one';
    }
    openTurn = undefined;
  } else if (t === 'step' || t === 'shortened') {
    if (openTurn === undefined || own(body, 'turn') !== openTurn) {
      return `a ${t === 'step' ? t : 'shortening'} stands outside the turn it belongs to`;
    }
  } else if (t === 'pending') {
    if (openTurn !== undefined) {
      return 'a note to tell stands inside a turn';
    }
  } else if (t === 'cut') {
    if (!isCount(own(body, 'bytes'))) {
      return 'a cut does not say how many bytes';
    }
  }
  return {
    next: seq + 1,
    sum: state.sum,
    turns,
    openTurn,
    final: t === 'stopped' || t === 'sealed',
  };
}

/**
 * The bytes of a line, exactly.
 *
 * 1. The base is the text `JSON.stringify({ seq, t, body })`: the three
 *    members in this order, no white space between tokens, the text escaped
 *    as `JSON.stringify` escapes it, so a line feed inside a text is written
 *    as a backslash and an n.
 * 2. The check value is the first sixteen characters of the lower-case
 *    hexadecimal SHA-256 of these bytes, in this order: the check value of
 *    the line before as sixteen ASCII characters, or nothing for the first
 *    line; then the base in UTF-8. The line feed is not part of it.
 * 3. The line is the base without its closing brace, then `,"sum":"`, the
 *    check value, `"}`, and one line feed (byte 0x0A). UTF-8, no byte order mark.
 *
 * So the bytes the check value covers are the bytes before the check value,
 * closed by a brace, and reading a line needs no second way of writing JSON.
 * The check value finds damage. It proves neither who wrote a line nor that
 * the line reached the disk.
 */
export function encodeLine(
  record: JournalRecord,
  previousSum: string,
): { bytes: Uint8Array; sum: string } {
  const base = JSON.stringify({ seq: record.seq, t: record.t, body: record.body });
  const sum = checkValue(previousSum, base);
  return { bytes: encoder.encode(`${base.slice(0, -1)},"sum":"${sum}"}\n`), sum };
}

const SUM_SUFFIX = /,"sum":"([0-9a-f]{16})"\}$/;

/**
 * Reads one line, without its line feed, and checks it against the line
 * before. The answer is the record with its check value, or a reason in
 * words why this is not a line of the journal. A line of a kind this code
 * does not know, with the right check value, was written by a newer iCode:
 * it is whole, and has its check value alone.
 */
export function decodeLine(
  line: Uint8Array,
  previousSum: string,
): { record: JournalRecord; sum: string } | { record: undefined; sum: string } | string {
  // The writer never writes one, and a decoder would drop it without a word,
  // so bytes would be in the file that no check value covers.
  if (line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) {
    return 'a line begins with a byte order mark';
  }
  let text: string;
  try {
    text = strictDecoder.decode(line);
  } catch {
    return 'a line is not UTF-8';
  }
  const found = SUM_SUFFIX.exec(text);
  if (found === null) {
    return 'a line has no check value';
  }
  const base = `${text.slice(0, found.index)}}`;
  const sum = found[1] ?? '';
  if (checkValue(previousSum, base) !== sum) {
    return 'a check value does not fit its line';
  }
  let value: unknown;
  try {
    value = JSON.parse(base);
  } catch {
    return 'a line is not JSON';
  }
  if (!isRecordObject(value) || !isCount(value.seq) || !isRecordObject(value.body)) {
    return 'a line has not the shape of a record';
  }
  if (typeof value.t !== 'string') {
    return 'a line has not the shape of a record';
  }
  if (!(JOURNAL_KINDS as readonly string[]).includes(value.t)) {
    return { record: undefined, sum };
  }
  // The same copy the writer takes: what the writer would refuse, such as
  // content nested too deep, is no line of a journal, and what is given
  // back cannot be changed.
  const kept = jsonSnapshot(value.body);
  if (kept === undefined) {
    return 'a line holds what a line may not hold';
  }
  const body = kept.value as Readonly<Record<string, unknown>>;
  // The bytes must be the ones this code would write, or the check value
  // would cover something other than what is read.
  const record: JournalRecord = { seq: value.seq, t: value.t as JournalKind, body };
  if (JSON.stringify({ seq: record.seq, t: record.t, body }) !== base) {
    return 'a line is not written as a record is written';
  }
  return { record, sum };
}

/** How a file ends after its valid part. */
export type JournalEnd =
  /** Nothing follows the valid part. */
  | 'clean'
  /** Bytes follow that do not end in a line feed: a write that was not finished. */
  | 'partial'
  /** A whole line follows that is not a line of this journal. */
  | 'damaged'
  /** The header states a newer format than this code knows, or a whole line follows of a kind it does not. */
  | 'newer'
  /** There is no header: the file holds no session. */
  | 'empty';

export interface JournalReading {
  /** The valid part: the unbroken run of good lines from the first on. */
  readonly records: readonly JournalRecord[];
  /** The check value of each of those lines, in the same order. */
  readonly sums: readonly string[];
  /** How many bytes the valid part has. */
  readonly validBytes: number;
  readonly state: JournalState;
  readonly end: JournalEnd;
  /** Why the valid part ends where it does, when it is damaged. */
  readonly reason?: string;
}

/**
 * Reads the bytes of a journal file. It changes nothing.
 *
 * The valid part is the unbroken run of lines from the first on, each of
 * which is a record with the next number and the right check value, of a
 * known kind, standing where it may. A line that merely parses further on
 * does not make anything before it good.
 */
export function readJournal(bytes: Uint8Array): JournalReading {
  const records: JournalRecord[] = [];
  const sums: string[] = [];
  let state = EMPTY_STATE;
  let offset = 0;
  const done = (end: JournalEnd, reason?: string): JournalReading => ({
    records,
    sums,
    validBytes: offset,
    state,
    end,
    ...(reason === undefined ? {} : { reason }),
  });
  for (;;) {
    const feed = bytes.indexOf(LINE_FEED, offset);
    if (feed === -1) {
      if (offset === bytes.length) {
        return done(records.length === 0 ? 'empty' : 'clean');
      }
      // A header that was never finished is no session at all.
      return done(records.length === 0 ? 'empty' : 'partial');
    }
    if (feed + 1 - offset > MAX_LINE_BYTES) {
      return done('damaged', 'a line is longer than a line may be');
    }
    const decoded = decodeLine(bytes.subarray(offset, feed), state.sum);
    if (typeof decoded === 'string') {
      return done('damaged', decoded);
    }
    if (decoded.record === undefined) {
      return done('newer');
    }
    const after = advance(state, decoded.record);
    if (typeof after === 'string') {
      return done('damaged', after);
    }
    if (
      decoded.record.t === 'header' &&
      (own(decoded.record.body, 'format') as number) > JOURNAL_FORMAT
    ) {
      return done('newer');
    }
    records.push(decoded.record);
    sums.push(decoded.sum);
    state = { ...after, sum: decoded.sum };
    offset = feed + 1;
  }
}
