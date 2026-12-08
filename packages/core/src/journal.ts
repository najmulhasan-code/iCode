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
  } else if (t === 'step') {
    if (openTurn === undefined || own(body, 'turn') !== openTurn) {
      return 'a step stands outside the turn it belongs to';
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
 * words why this is not a line of the journal.
 */
function decodeLine(
  line: Uint8Array,
  previousSum: string,
): { record: JournalRecord; sum: string } | string {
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
  if (typeof value.t !== 'string' || !(JOURNAL_KINDS as readonly string[]).includes(value.t)) {
    return 'a line is of an unknown kind';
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
  /** The header states a newer format than this code knows. */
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

/**
 * What a journal needs of a file. Each operation may fail, and a write may
 * take fewer bytes than it was given.
 */
export interface JournalFile {
  size(): Promise<number>;
  /** Reads up to `length` bytes from `position`. Fewer come back at the end of the file. */
  read(position: number, length: number): Promise<Uint8Array>;
  /** Writes at `position` and tells how many bytes were taken. */
  write(bytes: Uint8Array, position: number): Promise<number>;
  /** Returns once what was written is on the disk, as far as the system can say. */
  sync(): Promise<void>;
  truncate(length: number): Promise<void>;
  close(): Promise<void>;
}

/** A line could not be added, and nothing was changed: it may not stand where it would, or is too long. */
export class JournalRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JournalRefusal';
  }
}

/**
 * The journal can no longer be written to: it was closed, its last line
 * allows nothing after it (it was sealed, or saving had stopped), or a line
 * could not be made to reach the disk. Every line added before this is
 * still good. The line that failed may or may not be in the file: its
 * saving could not be confirmed, which is not the same as not saved.
 */
export class JournalStopped extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JournalStopped';
  }
}

/** A file cannot be opened for writing: it is damaged, newer, or holds no session. */
export class JournalUnusable extends Error {
  readonly reading: JournalReading;

  constructor(reading: JournalReading) {
    super(
      reading.end === 'damaged'
        ? `the journal is damaged: ${reading.reason ?? 'unknown'}`
        : reading.end === 'newer'
          ? 'the journal was written by a newer version'
          : 'the file holds no journal',
    );
    this.name = 'JournalUnusable';
    this.reading = reading;
  }
}

const TOO_LONG = 'a line is longer than a line may be';
const NOT_A_BODY = 'a line holds something that is not an object JSON keeps';

/** The copy of what a line is to hold, or nothing when it is not a plain object of such data. */
function bodyCopy(body: unknown): Readonly<Record<string, unknown>> | undefined {
  const kept = jsonSnapshot(body)?.value;
  return isRecordObject(kept) ? kept : undefined;
}

/**
 * A line as it will be written after `state`, with the state after it.
 *
 * @throws JournalRefusal when the line may not stand there, is too long, or would not be read back.
 */
function checkedLine(
  state: JournalState,
  t: JournalKind,
  body: Readonly<Record<string, unknown>>,
): { record: JournalRecord; bytes: Uint8Array; after: JournalState } {
  const record: JournalRecord = { seq: state.next, t, body };
  const after = advance(state, record);
  if (typeof after === 'string') {
    throw new JournalRefusal(after);
  }
  let line: { bytes: Uint8Array; sum: string };
  try {
    line = encodeLine(record, state.sum);
  } catch {
    // A text can be longer than the engine can hold in one piece.
    throw new JournalRefusal(TOO_LONG);
  }
  if (line.bytes.length > MAX_LINE_BYTES) {
    throw new JournalRefusal(TOO_LONG);
  }
  // The bytes are read as a reader will read them, before they reach the
  // file, and a line this reader would not take is not written. It is a
  // guard against a mistake in this code or around it. It is no proof:
  // code that changes how every object is written to JSON, and does so
  // the same way for the reader, is not seen by it.
  const back = decodeLine(line.bytes.subarray(0, -1), state.sum);
  if (typeof back === 'string') {
    throw new JournalRefusal(`a line would not read back: ${back}`);
  }
  return { record, bytes: line.bytes, after: { ...after, sum: line.sum } };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * A journal open for writing. Lines are added one at a time, and a line is
 * added only when it is on the disk.
 */
export class Journal {
  readonly #file: JournalFile;
  #state: JournalState;
  /** Where the next line begins. */
  #offset: number;
  #stopped: string | undefined;
  /** The line being added, and every one waiting behind it. */
  #last: Promise<unknown> = Promise.resolve();
  /** Set once the journal is asked to close. */
  #closing: Promise<void> | undefined;

  private constructor(file: JournalFile, state: JournalState, offset: number) {
    this.#file = file;
    this.#state = state;
    this.#offset = offset;
  }

  /**
   * Starts a journal in an empty file, with a header that holds `body` and
   * the format.
   *
   * With `lines`, the journal starts with those lines after the header, as a
   * journal that continues another does. All of them are checked first, as
   * if they were added one by one, and nothing is written when one is
   * refused. Then the header and the lines are written together and forced
   * to disk once. That is not settled when it fails: the file is new, and
   * nothing has been told of it yet, so whoever started it closes it and
   * gives it up, also when every byte was written. Every line given is held
   * in memory, as it was given and as it is written, until the start ends.
   *
   * @throws JournalRefusal when the file is not empty or a line is refused. Nothing was written.
   * @throws JournalStopped when the start could not be written or forced to disk.
   */
  static async create(
    file: JournalFile,
    body: Readonly<Record<string, unknown>>,
    lines: readonly JournalLine[] = [],
  ): Promise<Journal> {
    // Copied here, before anything is waited for: what the caller does with
    // its objects after the call changes nothing. And copied before the
    // format is added: spreading the caller's object would read it, and
    // would make an object of whatever it is.
    const kept = bodyCopy(body);
    const copies = lines.map(([t, given]) => [t, bodyCopy(given)] as const);
    if ((await file.size()) !== 0) {
      throw new JournalRefusal('a journal is started only in an empty file');
    }
    if (kept === undefined) {
      throw new JournalRefusal(NOT_A_BODY);
    }
    const header = { ...kept, format: JOURNAL_FORMAT };
    if (copies.length === 0) {
      const journal = new Journal(file, EMPTY_STATE, 0);
      await journal.append('header', header);
      return journal;
    }
    let state = EMPTY_STATE;
    const pieces: Uint8Array[] = [];
    let length = 0;
    for (const [t, copy] of [['header', header] as const, ...copies]) {
      if (copy === undefined) {
        throw new JournalRefusal(NOT_A_BODY);
      }
      const line = checkedLine(state, t, copy);
      pieces.push(line.bytes);
      length += line.bytes.length;
      state = line.after;
    }
    const journal = new Journal(file, state, length);
    try {
      // One line after another, each at its place, so that the lines are
      // not held a second time as one piece.
      let at = 0;
      for (const piece of pieces) {
        await journal.#writeAll(piece, at);
        at += piece.length;
      }
      await file.sync();
    } catch {
      throw new JournalStopped('the journal could not be started');
    }
    return journal;
  }

  /**
   * Opens a journal that this process created, to go on writing.
   *
   * The whole file is checked before anything is changed. A half-written end
   * is cut off, the cut is forced to disk, and a line records it. A file that
   * is damaged, newer, or holds no session is left exactly as it is. A file
   * whose last line allows nothing after it opens, is not changed, and takes
   * no line: `stopped` says so.
   *
   * @throws JournalUnusable with what could be read.
   * @throws JournalStopped when the half-written end could not be cut.
   */
  static async open(file: JournalFile): Promise<Journal> {
    // The whole file is read into memory. A line is bounded; a file is not,
    // and whoever opens journals must keep an eye on their size.
    const size = await file.size();
    const bytes = await readAll(file, size);
    if (bytes.length !== size) {
      throw new JournalStopped('the journal could not be read to its end');
    }
    const reading = readJournal(bytes);
    if (reading.end === 'damaged' || reading.end === 'newer' || reading.end === 'empty') {
      throw new JournalUnusable(reading);
    }
    const journal = new Journal(file, reading.state, reading.validBytes);
    if (reading.end === 'partial' && !reading.state.final) {
      const cut = bytes.length - reading.validBytes;
      try {
        await file.truncate(reading.validBytes);
        await file.sync();
      } catch {
        throw new JournalStopped('the half-written end of the journal could not be cut');
      }
      await journal.append('cut', { bytes: cut });
    } else if (reading.end === 'partial') {
      // Nothing may follow the last line a file may have, so nothing is
      // written, and the journal stays closed to writing.
      journal.#stopped = 'its last line allows nothing after it';
    }
    return journal;
  }

  /** What has been added so far, as far as it decides what may come next. */
  get state(): JournalState {
    return this.#state;
  }

  /** Why the journal can no longer be written to, if it cannot. */
  get stopped(): string | undefined {
    return (
      this.#stopped ?? (this.#state.final ? 'its last line allows nothing after it' : undefined)
    );
  }

  /**
   * Adds a line. Resolves with the record once it is on the disk, and not
   * before. Lines are added in the order of the calls.
   *
   * @throws JournalRefusal when the line may not stand here or is too long. Nothing was changed.
   * @throws JournalStopped when the journal can no longer be written to.
   */
  append(t: JournalKind, body: Readonly<Record<string, unknown>>): Promise<JournalRecord> {
    if (this.#closing !== undefined) {
      return Promise.reject(new JournalStopped('the journal is closed'));
    }
    // Taken now, before the line waits its turn: what the caller does with
    // its object afterwards changes nothing.
    const kept = bodyCopy(body);
    if (kept === undefined) {
      return Promise.reject(new JournalRefusal(NOT_A_BODY));
    }
    const added = this.#last.then(
      () => this.#append(t, kept),
      () => this.#append(t, kept),
    );
    this.#last = added.catch(() => undefined);
    return added;
  }

  /**
   * Closes the journal. From this call on no line is accepted. The lines
   * accepted before it are added first, then the file is closed. Calling it
   * again gives the same result, also when closing the file failed.
   */
  close(): Promise<void> {
    this.#closing ??= this.#last.then(() => this.#file.close());
    return this.#closing;
  }

  async #append(t: JournalKind, body: Readonly<Record<string, unknown>>): Promise<JournalRecord> {
    const why = this.stopped;
    if (why !== undefined) {
      throw new JournalStopped(`the journal is no longer written to: ${why}`);
    }
    const line = checkedLine(this.#state, t, body);
    const at = this.#offset;
    try {
      await this.#writeAll(line.bytes, at);
    } catch {
      await this.#settle(line.bytes, at);
    }
    try {
      await this.#file.sync();
    } catch {
      // Not tried again. After a force to disk fails, a system may drop the
      // bytes it could not write and report the next force as done, so a
      // second one that succeeds would prove nothing.
      this.#stopped = 'a line could not be forced to disk';
      throw new JournalStopped(`the journal is no longer written to: ${this.#stopped}`);
    }
    this.#offset = at + line.bytes.length;
    this.#state = line.after;
    return line.record;
  }

  /** Writes every byte, however few the file takes at a time. */
  async #writeAll(bytes: Uint8Array, at: number): Promise<void> {
    let written = 0;
    while (written < bytes.length) {
      const taken = await this.#file.write(bytes.subarray(written), at + written);
      if (!isCount(taken) || taken === 0 || taken > bytes.length - written) {
        throw new Error('the file took no bytes');
      }
      written += taken;
    }
  }

  /**
   * Settles a line whose write failed, by looking at the place where it
   * belongs. When it returns, the whole line is there, and has still to be
   * forced to disk: bytes that can be read back are not yet safe.
   *
   * If the whole line is there, exactly, nothing is done. If a first part of
   * it is there, or nothing, the file is cut back to the end of the line
   * before, the cut is forced to disk, and the line is written once more.
   * Anything else, or a failure on the way, ends all writing to this file.
   */
  async #settle(line: Uint8Array, at: number): Promise<void> {
    const stop = (reason: string): never => {
      this.#stopped = reason;
      throw new JournalStopped(`the journal is no longer written to: ${reason}`);
    };
    let found: Uint8Array;
    let size: number;
    try {
      size = await this.#file.size();
      found = await readAll(this.#file, Math.min(size, at + line.length), at);
    } catch {
      return stop('a failed write could not be looked at');
    }
    if (size > at + line.length || size < at) {
      return stop('the file is not as long as this process left it');
    }
    if (!sameBytes(found, line.subarray(0, found.length))) {
      return stop('the file holds other bytes than were written');
    }
    if (found.length === line.length) {
      return;
    }
    try {
      await this.#file.truncate(at);
      await this.#file.sync();
      await this.#writeAll(line, at);
    } catch {
      return stop('a line could not be written again');
    }
  }
}

/** The most bytes asked of a file at once, so that no single read needs a second copy of a large file. */
const READ_PIECE = 1024 * 1024;

/** Reads the bytes from `from` up to `end`, however few the file gives at a time. */
async function readAll(file: JournalFile, end: number, from = 0): Promise<Uint8Array> {
  const bytes = new Uint8Array(Math.max(0, end - from));
  let read = 0;
  while (read < bytes.length) {
    const piece = await file.read(from + read, Math.min(bytes.length - read, READ_PIECE));
    if (piece.length === 0) {
      return bytes.subarray(0, read);
    }
    bytes.set(piece.subarray(0, bytes.length - read), read);
    read += Math.min(piece.length, bytes.length - read);
  }
  return bytes;
}
