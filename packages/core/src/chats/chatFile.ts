import { createHash, randomBytes, randomInt } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import {
  EMPTY_STATE,
  JOURNAL_FORMAT,
  type JournalLine,
  type JournalRecord,
  type JournalState,
  MAX_LINE_BYTES,
  advance,
  decodeLine,
  encodeLine,
  jsonSnapshot,
} from './journal.js';
import { type SessionReading, readSession } from './sessionRecords.js';
import { StorageRefused, checkedRoot, inside, itself } from '../storage.js';

// One saved chat is one file of lines, and the file is all there is of it.
// This module names such a file, makes it, reads it and adds to it. It never
// removes or changes a byte of it.
//
// The order in the file decides what the chat is. Every line has a check
// value over the line before it, so it fits after that one line only. The
// first line that fits the last good one is the next, and every reader finds
// the same. So two windows that write at the same moment lose nothing: one
// line comes first, and the window whose line came second finds that out by
// reading what is there, before it says that anything was saved.
//
// What fits nowhere stays in the file and is passed over: the line that came
// second, and a line of which a part never arrived. The next write begins
// with a line feed then, so that it is a line of its own.
//
// A line that was answered as saved and is damaged later is not passed over
// when lines follow it: these are numbered further than the next one, so one
// is missing. The chat is for reading only then.
//
// The first line of every write holds a code of its writer. So two windows
// that write the same words in the same moment write different lines, and only
// one of them is told that its line was saved.
//
// Lines that belong together go to the disk in one write, and are forced to
// it before the write is answered. When only some of them arrived, those are
// a chat as well: each may be the last line.

/** The folder of all chats, inside the folder that is given. */
export const CHATS_FOLDER = 'chats';
/** The group of the chats that were held with no folder open. */
const NO_FOLDER = 'no-folder';
/** How the name of the file of a chat ends. */
export const CHAT_FILE_END = '.jsonl';

export const CHAT_FILE_LIMITS = {
  /** No write makes the file of a chat larger than this. */
  maxChatBytes: 64 * 1024 * 1024,
  /**
   * Room kept at the end of a chat for ending its turn and saying that
   * saving stopped: no other write takes a chat into it.
   */
  endBytes: 1024 * 1024,
  /** The longest readable part of the name of a group, in characters. */
  groupName: 40,
  /** The longest title kept in the first line. */
  title: 200,
  /** How many names are tried for a new chat. */
  nameTries: 20,
} as const;

/** Ways something with the file of a chat is answered without its value. */
export type ChatFileRefusal =
  /** There is no such file, or no longer. */
  | 'missing'
  /** The file has no readable first line, so it is no chat. */
  | 'empty'
  /** A newer iCode made it, or added to it. Nothing was written. */
  | 'newer'
  /** A line or the chat would be, or is, larger than is allowed. */
  | 'too-large'
  /** The lines are not ones the chat may have next. Nothing was written. */
  | 'invalid'
  /** The chat is damaged before its end, and takes no more lines. */
  | 'damaged'
  /** The lines are not saved, since another window wrote first. The chat is to be opened again. */
  | 'conflict'
  /** Another program holds the file for the moment. Nothing was written. */
  | 'busy'
  /** The disk is full. */
  | 'full'
  /** The disk failed, or a link or a folder is where the file must be. */
  | 'failed';

export type ChatFileOutcome<T> =
  { readonly outcome: 'done'; readonly value: T } | { readonly outcome: ChatFileRefusal };

/** The place of the chats of one set of folders. */
export interface ChatGroup {
  /** The folder that is given, in the form names are joined to. */
  readonly root: string;
  /** The name of the group, which is the name of its folder. */
  readonly name: string;
  /** The folders the chats belong to, sorted. None when no folder is open. */
  readonly folders: readonly string[];
}

/** What a new chat begins with. */
export interface ChatStart {
  readonly at: number;
  /** What the person wrote first. Its beginning is kept in the first line, for a list. */
  readonly title?: string;
  /** The lines after the first, written together with it. */
  readonly lines?: readonly JournalLine[];
}

/** Smaller in tests. */
export interface ChatFileSizes {
  readonly maxChatBytes?: number;
  readonly endBytes?: number;
}

/** What a chat holds up to some line. */
interface Content {
  readonly records: readonly JournalRecord[];
  /** The check value of each line. */
  readonly sums: readonly string[];
  readonly state: JournalState;
  readonly reading: SessionReading;
  /** Where its last line ends in the file. */
  readonly bytes: number;
}

/** The code of a failure, as the file system gives one, when it is text. */
export function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** A failure of the disk, as what is answered. */
export function refusalOf(error: unknown): ChatFileRefusal {
  const code = codeOf(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return 'missing';
  }
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return 'full';
  }
  // On Windows a scanner or a backup can hold a file for a moment.
  const held = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
  return held && process.platform === 'win32' ? 'busy' : 'failed';
}

/**
 * The name of the group of some folders: the name of the first of them, made
 * safe for every system, and a part of a hash that tells folders of one name
 * apart. Letters of every script stay. The hash at the end also keeps the
 * name from being one that Windows gives to a device.
 *
 * @param folders The open folders as the disk spells them, in any order.
 */
export function groupName(folders: readonly string[]): string {
  const sorted = [...folders].sort();
  const [first] = sorted;
  if (first === undefined) {
    return NO_FOLDER;
  }
  const last = first.split(/[\\/]/).findLast((name) => name !== '') ?? '';
  const safe = last
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-/, '');
  const short = Array.from(safe).slice(0, CHAT_FILE_LIMITS.groupName).join('').replace(/-$/, '');
  const hash = createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 8);
  return `${short === '' ? 'folder' : short}-${hash}`;
}

/** The name of a chat that begins at a time: the time on the clock of this computer, and four letters. */
function newName(at: number): string {
  const time = new Date(at);
  const two = (value: number): string => String(value).padStart(2, '0');
  const letters = Array.from({ length: 4 }, () => String.fromCharCode(97 + randomInt(26))).join('');
  const day = `${String(time.getFullYear()).padStart(4, '0')}-${two(time.getMonth() + 1)}-${two(time.getDate())}`;
  return `${day}-${two(time.getHours())}${two(time.getMinutes())}-${letters}`;
}

/** Whether a text is the name of a chat. No other text is ever made into a path. */
export function isChatName(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}-\d{4}-[a-z]{4}$/.test(name);
}

const chatsOf = (group: ChatGroup): string => inside(group.root, CHATS_FOLDER);
/** The folder of a group. */
export const folderOf = (group: ChatGroup): string => inside(chatsOf(group), group.name);
const pathOf = (group: ChatGroup, name: string): string =>
  inside(folderOf(group), `${name}${CHAT_FILE_END}`);

/** Whether a folder is there, and no link to one. */
async function isFolder(path: string): Promise<boolean> {
  return (await lstat(path)).isDirectory();
}

/**
 * Forces the names in a folder to the disk, so that a file made in it is
 * still there after a power cut. Windows has no such step, and neither have
 * some shared folders: a chat is saved there all the same.
 */
export async function forceFolder(path: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } catch (error) {
    const code = codeOf(error);
    if (code !== 'EINVAL' && code !== 'ENOTSUP') {
      throw error;
    }
  } finally {
    await handle.close();
  }
}

/** Makes a folder that only this person may read, when it is not there. Says whether a folder is there now. */
async function makeFolder(path: string, parent: string): Promise<boolean> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') {
      throw error;
    }
    return isFolder(path);
  }
  await forceFolder(parent);
  return true;
}

/**
 * The folder that is given, or where it leads: a person can keep it in
 * another place and leave a link. The link is followed once, here, and no
 * link inside it ever is.
 */
async function rootOf(given: string, platform: string): Promise<string> {
  try {
    if ((await lstat(itself(given))).isSymbolicLink()) {
      return checkedRoot(await realpath(itself(given)), platform);
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') {
      throw error;
    }
  }
  return given;
}

/**
 * The place of the chats of some folders, made ready: the folder that is
 * given and the folder of all chats are made when they are not there. The
 * folder of the group comes with its first chat.
 *
 * @param root A folder of iCode's own, or a link to one, as a whole path. The folder it is in must be there.
 * @param folders The open folders as the disk spells them, in any order.
 * @throws StorageRefused with the reason, which names no path.
 */
export async function openChatGroup(
  root: string,
  folders: readonly string[],
  platform: string = process.platform,
): Promise<ChatGroup> {
  const given = checkedRoot(root, platform);
  try {
    const place = await rootOf(given, platform);
    const group = { root: place, name: groupName(folders), folders: [...folders].sort() };
    const parent = place.slice(0, place.lastIndexOf('/'));
    if (!(await makeFolder(itself(place), itself(parent)))) {
      throw new StorageRefused('root-not-a-folder');
    }
    if (!(await makeFolder(chatsOf(group), itself(place)))) {
      throw new StorageRefused('store-not-a-folder');
    }
    return group;
  } catch (error) {
    throw error instanceof StorageRefused ? error : new StorageRefused('failed', codeOf(error));
  }
}

const LINE_FEED = Uint8Array.of(0x0a);

/** A link is not followed, where the system can be told so while it opens a file. */
const NO_LINK = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
export const TO_READ = constants.O_RDONLY | NO_LINK;
/** Every write goes to the end of the file, so it can never go over what something else wrote. */
const TO_ADD = constants.O_RDWR | constants.O_APPEND | NO_LINK;

/**
 * Looks whether the folder of a group and those it is in are folders, and no links.
 *
 * @throws Error when one is not.
 */
export async function checkFolders(group: ChatGroup): Promise<void> {
  for (const folder of [itself(group.root), chatsOf(group), folderOf(group)]) {
    if (!(await isFolder(folder))) {
      throw new Error('a folder of the chat is no folder');
    }
  }
}

/**
 * Opens the file of a chat that is there. A link in its place, or in the
 * place of a folder it is in, is not followed.
 */
async function openChat(group: ChatGroup, path: string, flags: number): Promise<FileHandle> {
  await checkFolders(group);
  const named = await lstat(path, { bigint: true });
  if (!named.isFile()) {
    throw new Error('the chat is no file');
  }
  const handle = await open(path, flags);
  try {
    // Windows cannot be told to refuse a link: what was opened must be what was looked at.
    if ((await handle.stat({ bigint: true })).ino !== named.ino) {
      throw new Error('the chat was replaced while it was opened');
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

/** Reads a file from a place in it up to the size it has now. */
async function readFrom(handle: FileHandle, from: number, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(size - from);
  let at = 0;
  while (at < bytes.length) {
    const { bytesRead } = await handle.read(bytes, at, bytes.length - at, from + at);
    if (bytesRead === 0) {
      break;
    }
    at += bytesRead;
  }
  return bytes.subarray(0, at);
}

/**
 * What follows the last line of a chat and is no line of it. An unfinished
 * line is one of which a part never arrived, or a saved one whose end is
 * damaged: the two look the same. A damaged line arrived whole.
 */
export type ChatTail = 'unfinished' | 'damaged';

/** The lines that were found from some place in the file on. */
interface Found {
  readonly records: readonly JournalRecord[];
  readonly sums: readonly string[];
  /** Where in the file each of them ends. */
  readonly ends: readonly number[];
  readonly state: JournalState;
  readonly tail: ChatTail | undefined;
  /** Why the chat goes on no further, though lines follow. */
  readonly damage: string | undefined;
  readonly newer: boolean;
}

/** The number a line says it has, when its beginning can be read. */
function numberIn(line: Uint8Array): number | undefined {
  const number = /^\{"seq":(\d{1,15}),/.exec(
    Buffer.from(line.subarray(0, 32)).toString('latin1'),
  )?.[1];
  return number === undefined ? undefined : Number(number);
}

/** What a line is that cannot be read. As it is written it holds no zero byte, and ends in this way. */
const tailOf = (line: Uint8Array): ChatTail =>
  line.includes(0) || Buffer.from(line.subarray(-2)).toString('latin1') !== '"}'
    ? 'unfinished'
    : 'damaged';

/** Finds the lines of a chat in the bytes from a place in its file on, where `before` ends. */
function findLines(
  bytes: Uint8Array,
  from: number,
  before: Pick<Content, 'sums' | 'state'>,
): Found {
  const records: JournalRecord[] = [];
  const sums = [...before.sums];
  const ends: number[] = [];
  let { state } = before;
  let tail: ChatTail | undefined;
  let why: string | undefined;
  /** The check value and the number of the line directly before, when that came second. */
  let second: { readonly sum: string; readonly number: number } | undefined;
  const found = (damage?: string, newer = false): Found => ({
    records,
    sums: sums.slice(before.sums.length),
    ends,
    state,
    tail,
    damage,
    newer,
  });
  for (let at = 0; at < bytes.length;) {
    const feed = bytes.indexOf(0x0a, at);
    if (feed === -1) {
      // Without its line feed a line is not there yet.
      tail ??= 'unfinished';
      break;
    }
    const line = bytes.subarray(at, feed);
    at = feed + 1;
    if (line.length === 0) {
      continue;
    }
    const read =
      line.length < MAX_LINE_BYTES
        ? decodeLine(line, state.sum)
        : 'a line is longer than a line may be';
    if (typeof read !== 'string' && read.record === undefined) {
      return found(undefined, true);
    }
    const after = typeof read === 'string' ? read : advance(state, read.record);
    if (typeof read !== 'string' && typeof after !== 'string') {
      if (state.next === 0 && Number(read.record.body.format) > JOURNAL_FORMAT) {
        return found(undefined, true);
      }
      records.push(read.record);
      sums.push(read.sum);
      ends.push(from + at);
      state = { ...after, sum: read.sum };
      tail = why = second = undefined;
      continue;
    }
    const number = numberIn(line) ?? 0;
    // It came second when it fits an earlier line, or the one directly before
    // that came second too: they were written together.
    const came = [number < state.next ? sums[number - 1] : undefined, second?.sum]
      .filter((sum) => sum !== undefined)
      .map((sum) => decodeLine(line, sum))
      .find((other) => typeof other !== 'string');
    if (came !== undefined) {
      second = { sum: came.sum, number };
      continue;
    }
    // The last that arrived of such a write can be a part of a line.
    const ofSecond = second?.number === number - 1 && tailOf(line) === 'unfinished';
    second = undefined;
    if (number > state.next && !ofSecond) {
      return found(why ?? 'a line is missing');
    }
    why ??= typeof after === 'string' ? after : undefined;
    tail = tail === 'damaged' ? tail : tailOf(line);
  }
  return found();
}

/** Hands all bytes to the system in one call. Fewer than all taken is a full disk. */
async function writeAtOnce(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  const { bytesWritten } = await handle.write(bytes, 0, bytes.length, null);
  if (bytesWritten !== bytes.length) {
    throw Object.assign(new Error('not all was written'), { code: 'ENOSPC' });
  }
}

/**
 * Works out what a chat is with some lines more, and the bytes to write for
 * them. Lines the chat may not have next, or that would make it unreadable,
 * are refused here, before anything is written. The first line gets the code
 * of the writer, when there is one.
 */
function withLines(
  before: Omit<Content, 'reading'>,
  given: readonly JournalLine[],
  by?: string,
): { readonly content: Content; readonly added: Uint8Array } | 'invalid' | 'too-large' {
  const records = [...before.records];
  const sums = [...before.sums];
  const lines: Uint8Array[] = [];
  let state = before.state;
  let bytes = before.bytes;
  for (const [t, body] of given) {
    const kept = jsonSnapshot(body);
    if (kept === undefined) {
      return 'invalid';
    }
    const record: JournalRecord = {
      seq: state.next,
      t,
      body: Object.freeze({
        ...(kept.value as Readonly<Record<string, unknown>>),
        ...(by === undefined || lines.length > 0 ? {} : { by }),
      }),
    };
    const after = advance(state, record);
    if (typeof after === 'string') {
      return 'invalid';
    }
    const line = encodeLine(record, state.sum);
    if (line.bytes.length > MAX_LINE_BYTES) {
      return 'too-large';
    }
    state = { ...after, sum: line.sum };
    bytes += line.bytes.length;
    records.push(record);
    sums.push(line.sum);
    lines.push(line.bytes);
  }
  const reading = readSession(records);
  if (given.length === 0 || typeof reading === 'string' || reading.damage !== undefined) {
    return 'invalid';
  }
  return { content: { records, sums, state, reading, bytes }, added: Buffer.concat(lines) };
}

/**
 * Whether a file may have a size once some lines are added. Only the end of a
 * turn, and the line that says saving stopped, may take it into the room kept
 * at its end: a turn can always be ended.
 */
function hasRoom(
  size: number,
  lines: readonly JournalLine[],
  { maxChatBytes, endBytes }: Required<ChatFileSizes>,
): boolean {
  const ends = lines.every(([t]) => t === 'turn-end' || t === 'stopped');
  return size <= (ends ? maxChatBytes : maxChatBytes - endBytes);
}

const sizesOf = (sizes: ChatFileSizes): Required<ChatFileSizes> => ({
  maxChatBytes: sizes.maxChatBytes ?? CHAT_FILE_LIMITS.maxChatBytes,
  endBytes: sizes.endBytes ?? CHAT_FILE_LIMITS.endBytes,
});

/**
 * One saved chat, as it was made or read, and as this writer adds to it. The
 * file is open only while it is read or written, so that it can be moved.
 */
export class ChatFile {
  readonly group: ChatGroup;
  /**
   * The name of the chat, by which it is opened again. The first line keeps
   * the name the file was made with, which a copy of the file still has.
   */
  readonly name: string;
  /**
   * Why the chat is read only, when it is: a line before its end is not as
   * it was written, or holds something it may not. The reading of the chat
   * ends before that line.
   */
  readonly damage: string | undefined;
  /**
   * Whether a newer iCode added to the chat. It is read only then as well,
   * and its reading ends before the first line this iCode does not know.
   */
  readonly newer: boolean;
  #tail: ChatTail | undefined;
  readonly #path: string;
  readonly #sizes: Required<ChatFileSizes>;
  /** Tells the lines of this writer from the same words of another. */
  readonly #code = randomBytes(4).toString('hex');
  #content: Content;
  /** Set when nothing more is written from here: what every later write is answered. */
  #over: ChatFileRefusal | undefined;
  /** The writes, one after the other. */
  #last: Promise<unknown> = Promise.resolve();

  private constructor(
    group: ChatGroup,
    name: string,
    content: Content,
    sizes: Required<ChatFileSizes>,
    found: Partial<Pick<Found, 'damage' | 'tail' | 'newer'>> = {},
  ) {
    this.group = group;
    this.name = name;
    this.#path = pathOf(group, name);
    this.#content = content;
    this.damage = found.damage;
    this.newer = found.newer ?? false;
    this.#tail = found.tail;
    this.#sizes = sizes;
  }

  get records(): readonly JournalRecord[] {
    return this.#content.records;
  }

  /** The order state after the last line. */
  get state(): JournalState {
    return this.#content.state;
  }

  get reading(): SessionReading {
    return this.#content.reading;
  }

  /**
   * What follows the last line and is passed over. An unfinished line was
   * hardly ever answered as saved, and may be one that another window is
   * writing now. A damaged one probably was. The chat goes on either way.
   */
  get tail(): ChatTail | undefined {
    return this.#tail;
  }

  /** Where the last line of the chat ends in the file. */
  get bytes(): number {
    return this.#content.bytes;
  }

  /**
   * Makes a chat with its first line and what comes with it. The chat is on
   * the disk when this is done. When it is not done the file is removed
   * again, and a crash before that can leave one that is empty.
   */
  static async create(
    group: ChatGroup,
    start: ChatStart,
    given: ChatFileSizes = {},
  ): Promise<ChatFileOutcome<ChatFile>> {
    const sizes = sizesOf(given);
    try {
      const folders = [itself(group.root), chatsOf(group), folderOf(group)];
      for (const [place, folder] of folders.entries()) {
        // The folder that is given was made when the group was opened.
        const there = await (place === 0
          ? isFolder(folder)
          : makeFolder(folder, folders[place - 1] ?? folder));
        if (!there) {
          return { outcome: 'failed' };
        }
      }
      for (let tries = 0; tries < CHAT_FILE_LIMITS.nameTries; tries += 1) {
        const name = newName(start.at);
        const title = start.title?.slice(0, CHAT_FILE_LIMITS.title).replace(/[\uD800-\uDBFF]$/, '');
        const header: JournalLine = [
          'header',
          { format: JOURNAL_FORMAT, file: name, at: start.at, folders: group.folders, title },
        ];
        const lines = [header, ...(start.lines ?? [])];
        const made = withLines({ records: [], sums: [], state: EMPTY_STATE, bytes: 0 }, lines);
        if (typeof made === 'string') {
          return { outcome: made };
        }
        if (!hasRoom(made.added.length, lines, sizes)) {
          return { outcome: 'too-large' };
        }
        const path = pathOf(group, name);
        let handle: FileHandle;
        try {
          // Only when nothing has the name, also no link.
          handle = await open(path, 'wx', 0o600);
        } catch (error) {
          if (codeOf(error) === 'EEXIST') {
            continue;
          }
          throw error;
        }
        try {
          try {
            await writeAtOnce(handle, made.added);
            await handle.sync();
          } finally {
            await handle.close();
          }
          await forceFolder(folderOf(group));
        } catch (error) {
          await unlink(path).catch(() => undefined);
          throw error;
        }
        return { outcome: 'done', value: new ChatFile(group, name, made.content, sizes) };
      }
      return { outcome: 'failed' };
    } catch (error) {
      const why = refusalOf(error);
      return { outcome: why === 'missing' ? 'failed' : why };
    }
  }

  /** Reads a chat whole and checks every line. */
  static async open(
    group: ChatGroup,
    name: string,
    given: ChatFileSizes = {},
  ): Promise<ChatFileOutcome<ChatFile>> {
    const sizes = sizesOf(given);
    if (!isChatName(name)) {
      return { outcome: 'missing' };
    }
    let bytes: Uint8Array;
    try {
      const handle = await openChat(group, pathOf(group, name), TO_READ);
      try {
        const { size } = await handle.stat();
        // Two windows can each have looked at the size before the other wrote.
        // What both then left is more than one may write, and is still read.
        if (size > 2 * sizes.maxChatBytes) {
          return { outcome: 'too-large' };
        }
        bytes = await readFrom(handle, 0, size);
      } finally {
        await handle.close();
      }
    } catch (error) {
      return { outcome: refusalOf(error) };
    }
    const { records, sums, ends, state, ...found } = findLines(bytes, 0, {
      sums: [],
      state: EMPTY_STATE,
    });
    if (found.newer && records.length === 0) {
      return { outcome: 'newer' };
    }
    const reading = readSession(records);
    if (typeof reading === 'string') {
      return { outcome: 'empty' };
    }
    const content: Content = { records, sums, state, reading, bytes: ends.at(-1) ?? 0 };
    const damage = reading.damage ?? found.damage;
    return {
      outcome: 'done',
      value: new ChatFile(group, name, content, sizes, { ...found, damage }),
    };
  }

  /**
   * Adds lines that belong together, in one write. They are on the disk, and
   * the next lines of the chat for every reader, when this is done. When the
   * disk is full some of the first may have arrived: `records` tells. When it
   * failed in another way, nothing more is written from here.
   */
  append(lines: readonly JournalLine[]): Promise<ChatFileOutcome<ChatFile>> {
    const run = this.#last.then(() => this.#append(lines));
    this.#last = run;
    return run;
  }

  async #append(lines: readonly JournalLine[]): Promise<ChatFileOutcome<ChatFile>> {
    if (this.#over !== undefined) {
      return { outcome: this.#over };
    }
    if (this.damage !== undefined || this.newer) {
      return { outcome: this.newer ? 'newer' : 'damaged' };
    }
    const next = withLines(this.#content, lines, this.#code);
    if (typeof next === 'string') {
      return { outcome: next };
    }
    let handle: FileHandle;
    try {
      handle = await openChat(this.group, this.#path, TO_ADD);
    } catch (error) {
      return { outcome: refusalOf(error) };
    }
    let begun = false;
    try {
      const before = await this.#since(handle);
      if (
        before === undefined ||
        before.sums.length > 0 ||
        before.newer ||
        before.damage !== undefined
      ) {
        return this.#end('conflict');
      }
      // Several lines always begin with a line feed. Should the beginning of
      // another window's line arrive right now, the first of them would be
      // lost in it, and the second would look as if one before it is missing.
      const apart = !before.clean || lines.length > 1;
      const added = apart ? Buffer.concat([LINE_FEED, next.added]) : next.added;
      if (!hasRoom(before.size + added.length, lines, this.#sizes)) {
        return { outcome: 'too-large' };
      }
      begun = true;
      let full = false;
      try {
        await writeAtOnce(handle, added);
      } catch (error) {
        full = refusalOf(error) === 'full';
        if (!full) {
          throw error;
        }
      }
      if (!full) {
        // When this fails the writer ends. Asked again, a system can say that
        // all is on the disk although these lines never got there.
        await handle.datasync();
      }
      return this.#settle(await this.#since(handle), next.content, lines, full);
    } catch (error) {
      return begun ? this.#end('failed') : { outcome: refusalOf(error) };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** What came into the file after the last line this writer knows. Nothing when the file is shorter than that. */
  async #since(
    handle: FileHandle,
  ): Promise<(Found & { readonly size: number; readonly clean: boolean }) | undefined> {
    const { bytes: from } = this.#content;
    const { size } = await handle.stat();
    if (size < from) {
      return undefined;
    }
    const bytes = await readFrom(handle, from, size);
    const clean = bytes.length === 0 || bytes.at(-1) === 0x0a;
    return { ...findLines(bytes, from, this.#content), size, clean };
  }

  /**
   * Answers a write by what is in the file after it. Lines that arrived are
   * lines of the chat, also when the disk was full before the last of them.
   */
  #settle(
    found: Found | undefined,
    whole: Content,
    lines: readonly JournalLine[],
    full: boolean,
  ): ChatFileOutcome<ChatFile> {
    const first = this.#content.sums.length;
    const sums = found?.sums ?? [];
    const own = lines.findIndex((_line, at) => sums[at] !== whole.sums[first + at]);
    const arrived = own === -1 ? lines.length : own;
    const others = sums.length > arrived || found?.newer === true;
    if (found === undefined || (arrived < lines.length && (others || !full))) {
      return this.#end('conflict');
    }
    if (arrived > 0) {
      const part =
        arrived === lines.length
          ? { content: whole }
          : withLines(this.#content, lines.slice(0, arrived), this.#code);
      if (typeof part === 'string') {
        return this.#end('failed');
      }
      // Its place is not where it would be when something else lies between.
      this.#content = { ...part.content, bytes: found.ends[arrived - 1] ?? part.content.bytes };
      this.#tail = undefined;
    }
    return full ? { outcome: 'full' } : { outcome: 'done', value: this };
  }

  /** Nothing is written from here again. */
  #end(why: ChatFileRefusal): { readonly outcome: ChatFileRefusal } {
    this.#over = why;
    return { outcome: why };
  }
}
