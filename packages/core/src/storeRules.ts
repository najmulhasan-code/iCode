import { JOURNAL_FORMAT, type JournalLine, type JournalReading } from './journal.js';
import { readSession, turnEndBody } from './sessionRecords.js';

// The rules of the store that decide something: what counts as a journal,
// which chats are deleted, continued, in the list, and which files may be
// removed. There is no file in this module. It works on what was read of
// one workspace in one generation, and shows that the rules agree with each
// other. When things are seen, and what a power cut leaves, is the business
// of the store on disk.
//
// An id is unique within its generation only. Everything given to these
// functions together must come from one generation and one workspace.

/** An id of a journal or of a deletion: 32 hexadecimal digits. */
const ID = /^[0-9a-f]{32}$/;
/** A check value of a line: sixteen hexadecimal digits. */
const SUM = /^[0-9a-f]{16}$/;

/** The most files a chat may descend from. One more continuation is refused. */
export const MAX_LINEAGE = 1000;
/** The most bytes a header or the record of a deletion may have as JSON. */
export const MAX_HEADER_BYTES = 256 * 1024;

export function isStoreId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

/**
 * Where a file was continued: the last line of it that the continuation
 * carried, or its header when it carried none. A seal and the records of
 * cuts are not carried, and are no boundary.
 */
export interface Boundary {
  readonly file: string;
  readonly seq: number;
  readonly sum: string;
}

/** What the store keeps in the header of a journal, beside the format. */
export interface StoreHeader {
  /** The id of the file, the same as its folder. */
  readonly file: string;
  /** Every file it descends from, oldest first, each where it was continued. */
  readonly lineage: readonly Boundary[];
  /** How many lines after the header belong to the making of the file. */
  readonly start: number;
  /** The version of iCode that made the file. It decides nothing. */
  readonly app?: string;
  /** When the file was made, in milliseconds since 1970. It decides nothing. */
  readonly at?: number;
}

/**
 * One deletion: the chat that is deleted, and where its older files were
 * continued.
 *
 * A deletion deletes the one file it names, and nothing because of what it
 * descends from. Two programs that share no lock cannot agree on which
 * files descended from a chat at the moment it was deleted: whichever looks
 * first can miss a file that another window makes, and adds a turn to,
 * before the record is written. So a file that continues a deleted chat is
 * a chat of its own. It is in the list, the person sees it, and can delete
 * it too. What the person did not choose is never taken.
 *
 * The lineage keeps the older files of the chat out of the list while they
 * end where they were continued. A record is relied on as it stands, so
 * its lineage must be that of its chat and nothing else. The file of the
 * chat is never asked in its place: a chat deleted while it could not be
 * read has a record without a lineage, and its older files stay chats.
 */
export interface Deletion {
  readonly file: string;
  readonly lineage: readonly Boundary[];
  readonly at?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function bytesOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Reads a lineage for the file `own`, or says why it is none. */
function readLineage(value: unknown, own: string): readonly Boundary[] | string {
  if (!Array.isArray(value)) {
    return 'a lineage is not a list';
  }
  if (value.length > MAX_LINEAGE) {
    return 'a lineage is longer than a lineage may be';
  }
  const seen = new Set<string>([own]);
  const lineage: Boundary[] = [];
  for (const entry of value as unknown[]) {
    if (!isObject(entry) || !isStoreId(entry.file)) {
      return 'a lineage names something that is no id';
    }
    if (!isCount(entry.seq) || typeof entry.sum !== 'string' || !SUM.test(entry.sum)) {
      return 'a lineage does not say where a file was continued';
    }
    if (seen.has(entry.file)) {
      return 'a lineage names a file twice, or the file itself';
    }
    seen.add(entry.file);
    // Adding zero turns minus zero into zero, which is what is written.
    lineage.push({ file: entry.file, seq: entry.seq + 0, sum: entry.sum });
  }
  return lineage;
}

function readAt(value: unknown): { at?: number } | string {
  if (value === undefined) {
    return {};
  }
  return isCount(value) ? { at: value } : 'a time is not a count';
}

/**
 * Reads what the store keeps in a header, or says why it is not that. A
 * header decides something only when all of it is valid.
 */
export function readStoreHeader(body: Readonly<Record<string, unknown>>): StoreHeader | string {
  if (body.format !== JOURNAL_FORMAT) {
    return 'the header states another format than this code reads';
  }
  if (!isStoreId(body.file)) {
    return 'the header does not name its file by an id';
  }
  const lineage = readLineage(body.lineage, body.file);
  if (typeof lineage === 'string') {
    return lineage;
  }
  if (!isCount(body.start)) {
    return 'the header does not say how many lines belong to its making';
  }
  if (body.app !== undefined && typeof body.app !== 'string') {
    return 'the version in the header is not text';
  }
  const at = readAt(body.at);
  if (typeof at === 'string') {
    return at;
  }
  if (bytesOf(body) > MAX_HEADER_BYTES) {
    return 'the header is longer than a header may be';
  }
  return {
    file: body.file,
    lineage,
    start: body.start,
    ...(body.app === undefined ? {} : { app: body.app }),
    ...at,
  };
}

/**
 * The body of a header, without the format, which the journal adds.
 *
 * @throws Error when it would not be read back: a mistake of the caller.
 */
export function storeHeaderBody(header: StoreHeader): Record<string, unknown> {
  const body = {
    file: header.file,
    lineage: header.lineage.map(({ file, seq, sum }) => ({ file, seq, sum })),
    start: header.start,
    ...(header.app === undefined ? {} : { app: header.app }),
    ...(header.at === undefined ? {} : { at: header.at }),
  };
  const back = readStoreHeader({ ...body, format: JOURNAL_FORMAT });
  if (typeof back === 'string') {
    throw new Error(back);
  }
  return body;
}

/** The format of the record of a deletion. */
export const DELETION_FORMAT = 1;

/** Reads the record of a deletion, or says why it is none. */
export function readDeletion(value: unknown): Deletion | string {
  if (!isObject(value) || value.format !== DELETION_FORMAT) {
    return 'a deletion states another format than this code reads';
  }
  if (!isStoreId(value.file)) {
    return 'a deletion does not name its chat by an id';
  }
  const lineage = readLineage(value.lineage, value.file);
  if (typeof lineage === 'string') {
    return lineage;
  }
  const at = readAt(value.at);
  if (typeof at === 'string') {
    return at;
  }
  if (bytesOf(value) > MAX_HEADER_BYTES) {
    return 'a deletion is longer than a deletion may be';
  }
  return { file: value.file, lineage, ...at };
}

/**
 * The record of a deletion, as it is written.
 *
 * @throws Error when it would not be read back: a mistake of the caller.
 */
export function deletionRecord(deletion: Deletion): Record<string, unknown> {
  const record = {
    format: DELETION_FORMAT,
    file: deletion.file,
    lineage: deletion.lineage.map(({ file, seq, sum }) => ({ file, seq, sum })),
    ...(deletion.at === undefined ? {} : { at: deletion.at }),
  };
  const back = readDeletion(record);
  if (typeof back === 'string') {
    throw new Error(back);
  }
  return record;
}

/**
 * What one reading of a journal folder found.
 *
 * `sound`: a journal of this format with no damage anywhere, with what a
 * list and a decision need of it. The turns themselves are not kept, so
 * that many journals can be seen with one of them in memory at a time.
 * `damaged`: a journal that is there and cannot be relied on for anything;
 * its header is given when that much of it is good, since a deletion of a
 * chat it descends from still reaches it. `newer`: a journal of a later
 * format, of which nothing was read.
 */
export type SeenJournal =
  | {
      readonly id: string;
      readonly state: 'sound';
      readonly header: StoreHeader;
      /** Its last line that a continuation would carry, or its header. */
      readonly last: Omit<Boundary, 'file'>;
      /** Whether its last line seals it. */
      readonly sealed: boolean;
      /** Whether its last line says that saving stopped. */
      readonly stopped: boolean;
      /** The first message of the person, when there is a turn. */
      readonly first?: string;
      /** How many turns it holds. */
      readonly turns: number;
      /** The latest time a line of it states. */
      readonly lastAt?: number;
      /** The number of the turn that is open at its end, when one is. */
      readonly open?: number;
    }
  | {
      readonly id: string;
      readonly state: 'damaged';
      readonly reason: string;
      readonly header?: StoreHeader;
    }
  | { readonly id: string; readonly state: 'newer' };

/** A journal that is sound. */
export type SoundJournal = Extract<SeenJournal, { state: 'sound' }>;

/**
 * What a journal folder holds, from the reading of its file. Only a folder
 * whose marker is there is given to this: a folder without one is no
 * journal, whatever it holds.
 *
 * @param id The name of the folder.
 */
export function seeJournal(id: string, reading: JournalReading): SeenJournal {
  if (reading.end === 'newer') {
    return { id, state: 'newer' };
  }
  const damaged = (reason: string, header?: StoreHeader): SeenJournal => ({
    id,
    state: 'damaged',
    reason,
    ...(header === undefined ? {} : { header }),
  });
  const first = reading.records[0];
  if (first === undefined) {
    return damaged(reading.reason ?? 'the file holds no journal');
  }
  const header = readStoreHeader(first.body);
  if (typeof header === 'string') {
    return damaged(header);
  }
  // A file found in another folder than its own is not relied on, and its
  // header is not either.
  if (header.file !== id) {
    return damaged('the header names another file than its folder');
  }
  if (reading.end === 'damaged') {
    return damaged(reading.reason ?? 'a line is not a line of the journal', header);
  }
  if (reading.records.length < 1 + header.start) {
    return damaged('the file holds fewer lines than belong to its making', header);
  }
  const session = readSession(reading.records);
  if (typeof session === 'string') {
    return damaged(session, header);
  }
  if (session.damage !== undefined) {
    return damaged(session.damage, header);
  }
  return {
    id,
    state: 'sound',
    header,
    last: lastCarried(reading),
    sealed: session.end?.kind === 'sealed',
    stopped: session.end?.kind === 'stopped',
    ...(session.turns[0] === undefined ? {} : { first: session.turns[0].start.user }),
    turns: session.turns.length,
    ...(session.lastAt === undefined ? {} : { lastAt: session.lastAt }),
    ...(session.open === undefined ? {} : { open: session.open.turn }),
  };
}

/** Whether a continuation carries the line at `index`: not the header, a cut, or the seal. */
function isCarried(reading: JournalReading, index: number): boolean {
  const kind = reading.records[index]?.t;
  // A seal is always the last line: nothing may follow one.
  return index > 0 && kind !== 'cut' && kind !== 'sealed';
}

/**
 * The boundary of a file: the last line a continuation would carry, or the
 * header when it would carry none. A seal and the record of a cut add
 * nothing to a chat, so a file that got one after it was continued is still
 * continued. Every other line is carried and counts, also a note, a line
 * that says turns go as text, and the line that says saving stopped: a file
 * that got one of those after it was continued has gone on by itself.
 */
function lastCarried(reading: JournalReading): Omit<Boundary, 'file'> {
  let index = reading.records.length - 1;
  while (index > 0 && !isCarried(reading, index)) {
    index -= 1;
  }
  return { seq: index, sum: reading.sums[index] ?? '' };
}

/** Why a chat cannot be continued. */
export type Refusal =
  | { readonly why: 'not-found' | 'damaged' | 'newer' | 'deleted' | 'lineage-full' | 'stopped' }
  /** It was continued elsewhere. These are the chats in the list that descend from it. */
  | { readonly why: 'continued'; readonly by: readonly string[] };

/** A row of the list. */
export type Row =
  | {
      readonly id: string;
      readonly kind: 'chat';
      /** The first message of the person, whole. Whoever shows it shortens it. */
      readonly first: string;
      readonly turns: number;
      readonly lastAt?: number;
      readonly end?: 'sealed' | 'stopped';
      /** Whether it continues another file. */
      readonly continuation: boolean;
    }
  /** A saved chat is there and cannot be used. Nothing more is known of it. */
  | { readonly id: string; readonly kind: 'unusable'; readonly why: 'damaged' | 'newer' };

export interface Decided {
  /** The rows of the list, in the order the journals were given. */
  readonly rows: readonly Row[];
  /** The ids of the journals that are deleted. */
  readonly deleted: ReadonlySet<string>;
  /**
   * The journals that are continued and so out of the list: another journal
   * that is sound and holds a turn, or a deletion, has them in its lineage
   * at the last line they have now.
   */
  readonly continued: ReadonlySet<string>;
  /**
   * The journals whose contents may be removed, as far as this reading
   * goes: sound, sealed, and either deleted or continued by a deletion.
   * Whoever removes one reads it again just before.
   */
  readonly removable: ReadonlySet<string>;
}

const place = (entry: Boundary): string => `${entry.file} ${String(entry.seq)} ${entry.sum}`;

/** The files a journal descends from, as far as its header can be relied on. */
function ancestors(journal: SeenJournal): readonly Boundary[] {
  return journal.state === 'newer' ? [] : (journal.header?.lineage ?? []);
}

/**
 * Decides, from the journals whose marker is there and the deletions that
 * are ready, what is deleted, continued, in the list and removable.
 *
 * A journal is deleted when a deletion names it. It is continued when a
 * sound journal that holds a turn and is not deleted, or a deletion, has it
 * in its lineage at exactly the last line it has now that a continuation
 * would carry. A journal that is damaged or newer continues nothing, is
 * never continued, and allows no removal: what is in it beyond what can be
 * read is not known.
 *
 * Nothing decided here is taken back by a deletion that comes later: a
 * deletion only adds the file it names to the deleted, and the older files
 * of that chat, where they still end, to the continued.
 */
export function decide(journals: readonly SeenJournal[], deletions: readonly Deletion[]): Decided {
  const named = new Set(deletions.map((deletion) => deletion.file));
  const deleted = new Set(
    journals.filter((journal) => named.has(journal.id)).map((journal) => journal.id),
  );
  // Where files were continued, by journals that stay and by deletions.
  const byJournal = new Set<string>();
  const byDeletion = new Set<string>();
  for (const journal of journals) {
    // What a deleted chat continued is said by the record of its deletion
    // alone, as it was written. The file of the chat is not asked: it may
    // be unreadable at one reading, readable at the next and gone after,
    // and a decision that followed it would change each time.
    if (journal.state !== 'sound' || deleted.has(journal.id) || journal.turns === 0) {
      continue;
    }
    for (const entry of journal.header.lineage) {
      byJournal.add(place(entry));
    }
  }
  for (const deletion of deletions) {
    for (const entry of deletion.lineage) {
      byDeletion.add(place(entry));
    }
  }
  const rows: Row[] = [];
  const continued = new Set<string>();
  const removable = new Set<string>();
  for (const journal of journals) {
    const here = journal.state === 'sound' ? place({ file: journal.id, ...journal.last }) : '';
    const inDeletion = byDeletion.has(here);
    if (journal.state === 'sound' && journal.sealed && (deleted.has(journal.id) || inDeletion)) {
      removable.add(journal.id);
    }
    if (inDeletion || byJournal.has(here)) {
      continued.add(journal.id);
    }
    if (deleted.has(journal.id) || continued.has(journal.id)) {
      continue;
    }
    if (journal.state !== 'sound') {
      rows.push({ id: journal.id, kind: 'unusable', why: journal.state });
      continue;
    }
    if (journal.first === undefined) {
      continue;
    }
    rows.push({
      id: journal.id,
      kind: 'chat',
      first: journal.first,
      turns: journal.turns,
      ...(journal.lastAt === undefined ? {} : { lastAt: journal.lastAt }),
      ...(journal.sealed ? { end: 'sealed' as const } : {}),
      ...(journal.stopped ? { end: 'stopped' as const } : {}),
      continuation: journal.header.lineage.length > 0,
    });
  }
  return { rows, deleted, continued, removable };
}

/**
 * The record of deleting the row `id` of the list, from the same reading
 * the list is made from: the chat, and its lineage as its own header has
 * it. A file that cannot be used has no lineage that can be relied on, and
 * is deleted by a record without one.
 *
 * The answer is nothing when `id` is no row of the list.
 */
export function deletionOf(
  id: string,
  journals: readonly SeenJournal[],
  deletions: readonly Deletion[],
  at?: number,
): Deletion | undefined {
  const journal = journals.find((seen) => seen.id === id);
  if (journal === undefined || !decide(journals, deletions).rows.some((row) => row.id === id)) {
    return undefined;
  }
  return {
    file: id,
    lineage: journal.state === 'sound' ? journal.header.lineage : [],
    ...(at === undefined ? {} : { at }),
  };
}

/**
 * Whether the chat `id` can be continued, by the same reading the list is
 * made from. The answer is the journal to continue, or why not.
 */
export function continuable(
  id: string,
  journals: readonly SeenJournal[],
  deletions: readonly Deletion[],
): SoundJournal | Refusal {
  const journal = journals.find((seen) => seen.id === id);
  if (journal === undefined) {
    return { why: 'not-found' };
  }
  const decided = decide(journals, deletions);
  if (decided.deleted.has(id)) {
    return { why: 'deleted' };
  }
  if (journal.state !== 'sound') {
    return { why: journal.state };
  }
  if (decided.continued.has(id)) {
    // The chats in the list that hold all of it: those that have it in
    // their lineage where it ends now. One that continued it earlier holds
    // less. When there is none, what continued it was deleted, and with it
    // this part of it.
    const here = place({ file: id, ...journal.last });
    const listed = new Set(decided.rows.filter((row) => row.kind === 'chat').map((row) => row.id));
    const by = journals
      .filter(
        (other) => listed.has(other.id) && ancestors(other).some((entry) => place(entry) === here),
      )
      .map((other) => other.id);
    return by.length === 0 ? { why: 'deleted' } : { why: 'continued', by };
  }
  if (journal.stopped) {
    return { why: 'stopped' };
  }
  if (journal.header.lineage.length >= MAX_LINEAGE) {
    return { why: 'lineage-full' };
  }
  return journal;
}

/**
 * What a file that continues another starts with: its header, and the lines
 * after it. The source is judged here, from the reading that is copied, so
 * that what is judged and what is copied cannot be two things. The answer
 * is a reason when the source is not sound, or ends with the line that says
 * saving stopped.
 *
 * The lines are those of the source after its header, in order, as they
 * were read, without a final seal and without the records of cuts. A turn
 * that is open at the end is closed with one more line: as interrupted by a
 * stopped core when the source is sealed, since its writer gave it up, and
 * as copied when it is not, since its writer may still be running it.
 *
 * @param file The id of the new file.
 * @param source The id of the file that is continued, the name of its folder.
 */
export function continuation(
  file: string,
  source: string,
  reading: JournalReading,
  made: { readonly app?: string; readonly at?: number } = {},
):
  | { readonly header: StoreHeader; readonly lines: readonly JournalLine[] }
  | { readonly why: 'damaged' | 'newer' | 'stopped' | 'lineage-full' } {
  const seen = seeJournal(source, reading);
  if (seen.state !== 'sound') {
    return { why: seen.state };
  }
  if (seen.stopped) {
    return { why: 'stopped' };
  }
  if (seen.header.lineage.length >= MAX_LINEAGE) {
    return { why: 'lineage-full' };
  }
  const lines: JournalLine[] = [];
  reading.records.forEach((record, index) => {
    if (isCarried(reading, index)) {
      lines.push([record.t, record.body]);
    }
  });
  if (seen.open !== undefined) {
    lines.push([
      'turn-end',
      turnEndBody({
        turn: seen.open,
        outcome: 'interrupted',
        why: seen.sealed ? 'core-stopped' : 'copied',
      }),
    ]);
  }
  return {
    header: {
      file,
      lineage: [...seen.header.lineage, { file: source, ...seen.last }],
      start: lines.length,
      ...(made.app === undefined ? {} : { app: made.app }),
      ...(made.at === undefined ? {} : { at: made.at }),
    },
    lines,
  };
}
