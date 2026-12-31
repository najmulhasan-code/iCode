import { createHash, randomInt } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, unlink } from 'node:fs/promises';
import {
  EMPTY_STATE,
  JOURNAL_FORMAT,
  type JournalLine,
  type JournalRecord,
  type JournalState,
  MAX_LINE_BYTES,
  advance,
  encodeLine,
  jsonSnapshot,
  readJournal,
} from './journal.js';
import { type SessionReading, readSession } from './sessionRecords.js';
import { StorageRefused, checkedRoot, inside, itself } from './storage.js';

// One saved chat is one file of lines, and the file is all there is of it.
// This module names such a file, makes it, reads it and adds to it. Who may
// write to a chat when several windows are open is not decided here: a
// file must have one writer at a time, and what is checked here is only
// that nothing was written since this writer last looked.
//
// Every write is forced to the disk before the next one. So a crash can
// leave only the last write unfinished: its beginning, or, after a power
// cut, a last line with zero bytes where a part of it never arrived. What
// follows the last good line is then cut off before the next write, and
// never by reading.
//
// Lines that belong together go to the disk in one write. When only some of
// them arrived, those are a chat as well: each may be the last line.

/** The folder of all chats, inside the folder that is given. */
export const CHATS_FOLDER = 'chats';
/** The group of the chats that were held with no folder open. */
export const NO_FOLDER = 'no-folder';
/** How the name of the file of a chat ends. */
export const CHAT_FILE_END = '.jsonl';

export const CHAT_FILE_LIMITS = {
  /** A chat larger than this is not read. */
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
  /** A newer iCode made it. */
  | 'newer'
  /** A line or the chat would be, or is, larger than is allowed. */
  | 'too-large'
  /** The lines are not ones the chat may have next. Nothing was written. */
  | 'invalid'
  /** The chat is damaged before its end, and takes no more lines. */
  | 'damaged'
  /** The file is not as this writer left it: something else wrote to it. */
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
  readonly state: JournalState;
  readonly reading: SessionReading;
  /** How many bytes its lines take. */
  readonly bytes: number;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** A failure of the disk, as what is answered. */
function refusalOf(error: unknown): ChatFileRefusal {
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
const folderOf = (group: ChatGroup): string => inside(chatsOf(group), group.name);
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
async function forceFolder(path: string): Promise<void> {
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
 * The place of the chats of some folders, made ready: the folder that is
 * given and the folder of all chats are made when they are not there. The
 * folder of the group comes with its first chat.
 *
 * @param root A folder of iCode's own, as a whole path. The folder it is in must be there.
 * @param folders The open folders as the disk spells them, in any order.
 * @throws StorageRefused with the reason, which names no path.
 */
export async function openChatGroup(
  root: string,
  folders: readonly string[],
  platform: string = process.platform,
): Promise<ChatGroup> {
  const given = checkedRoot(root, platform);
  const group: ChatGroup = { root: given, name: groupName(folders), folders: [...folders].sort() };
  try {
    const parent = given.slice(0, given.lastIndexOf('/'));
    if (!(await makeFolder(itself(given), itself(parent)))) {
      throw new StorageRefused('root-not-a-folder');
    }
    if (!(await makeFolder(chatsOf(group), itself(given)))) {
      throw new StorageRefused('store-not-a-folder');
    }
  } catch (error) {
    throw error instanceof StorageRefused ? error : new StorageRefused('failed', codeOf(error));
  }
  return group;
}

/** A link is not followed, where the system can be told so while it opens a file. */
const NO_LINK = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
const TO_READ = constants.O_RDONLY | NO_LINK;
const TO_CUT = constants.O_RDWR | NO_LINK;
/** Every write goes to the end of the file, so it can never go over what something else wrote. */
const TO_ADD = constants.O_WRONLY | constants.O_APPEND | NO_LINK;

/**
 * Opens the file of a chat that is there. A link in its place, or in the
 * place of a folder it is in, is not followed.
 */
async function openChat(group: ChatGroup, path: string, flags: number): Promise<FileHandle> {
  for (const folder of [itself(group.root), chatsOf(group), folderOf(group)]) {
    if (!(await isFolder(folder))) {
      throw new Error('a folder of the chat is no folder');
    }
  }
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

/** Reads a file from its beginning, up to the size it has now. */
async function readWhole(handle: FileHandle, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let at = 0;
  while (at < size) {
    const { bytesRead } = await handle.read(bytes, at, size - at, at);
    if (bytesRead === 0) {
      break;
    }
    at += bytesRead;
  }
  return bytes.subarray(0, at);
}

/**
 * Whether what follows the good lines is one last line of which a part never
 * reached the disk. A disk shows zero bytes there, and a line as it is
 * written holds none.
 */
function endsUnfinished(rest: Uint8Array): boolean {
  return rest.indexOf(0x0a) === rest.length - 1 && rest.includes(0);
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
 * are refused here, before anything is written.
 */
function withLines(
  before: Omit<Content, 'reading'>,
  given: readonly JournalLine[],
  sizes: Required<ChatFileSizes>,
): { readonly content: Content; readonly added: Uint8Array } | 'invalid' | 'too-large' {
  const records = [...before.records];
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
      body: kept.value as Readonly<Record<string, unknown>>,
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
    lines.push(line.bytes);
  }
  // Only the end of a turn, and the line that says saving stopped, may take
  // the chat into the room kept at its end: a turn can always be ended.
  const ends = given.every(([t]) => t === 'turn-end' || t === 'stopped');
  if (bytes > (ends ? sizes.maxChatBytes : sizes.maxChatBytes - sizes.endBytes)) {
    return 'too-large';
  }
  const reading = readSession(records);
  if (given.length === 0 || typeof reading === 'string' || reading.damage !== undefined) {
    return 'invalid';
  }
  return { content: { records, state, reading, bytes }, added: Buffer.concat(lines) };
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
  readonly #path: string;
  readonly #sizes: Required<ChatFileSizes>;
  #content: Content;
  /** The length of the file as this writer last saw it: more than its lines after an unfinished write. */
  #length: number;
  /** Set when the file can no longer be written: what every later write is answered. */
  #over: ChatFileRefusal | undefined;
  /** The writes, one after the other. */
  #last: Promise<unknown> = Promise.resolve();

  private constructor(
    group: ChatGroup,
    name: string,
    content: Content,
    length: number,
    damage: string | undefined,
    sizes: Required<ChatFileSizes>,
  ) {
    this.group = group;
    this.name = name;
    this.#path = pathOf(group, name);
    this.#content = content;
    this.#length = length;
    this.damage = damage;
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

  /** How many bytes the lines of the chat take. */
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
        const made = withLines(
          { records: [], state: EMPTY_STATE, bytes: 0 },
          [header, ...(start.lines ?? [])],
          sizes,
        );
        if (typeof made === 'string') {
          return { outcome: made };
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
        const { content } = made;
        return {
          outcome: 'done',
          value: new ChatFile(group, name, content, content.bytes, undefined, sizes),
        };
      }
      return { outcome: 'failed' };
    } catch (error) {
      const why = refusalOf(error);
      return { outcome: why === 'missing' ? 'failed' : why };
    }
  }

  /**
   * Reads a chat whole and checks every line. It changes nothing: the
   * beginning of a write that was not finished is passed over, and may be a
   * write another window is in the middle of.
   */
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
        if (size > sizes.maxChatBytes) {
          return { outcome: 'too-large' };
        }
        bytes = await readWhole(handle, size);
      } finally {
        await handle.close();
      }
    } catch (error) {
      return { outcome: refusalOf(error) };
    }
    const journal = readJournal(bytes);
    const { records, state } = journal;
    if (journal.end === 'newer') {
      return { outcome: 'newer' };
    }
    const reading = readSession(records);
    if (typeof reading === 'string') {
      return { outcome: 'empty' };
    }
    const damage =
      reading.damage ??
      (journal.end === 'damaged' && !endsUnfinished(bytes.subarray(journal.validBytes))
        ? (journal.reason ?? 'a line is damaged')
        : undefined);
    const content: Content = { records, state, reading, bytes: journal.validBytes };
    return {
      outcome: 'done',
      value: new ChatFile(group, name, content, bytes.length, damage, sizes),
    };
  }

  /**
   * Adds lines that belong together, in one write. They are on the disk when
   * this is done. When it is not done the file ends where it ended before, or
   * else nothing is written to it from here again.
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
    if (this.damage !== undefined) {
      return { outcome: 'damaged' };
    }
    const next = withLines(this.#content, lines, this.#sizes);
    if (typeof next === 'string') {
      return { outcome: next };
    }
    if (this.#length > this.#content.bytes) {
      const cut = await this.#cut(this.#length, this.#length);
      if (cut !== undefined) {
        return { outcome: cut };
      }
    }
    let handle: FileHandle;
    try {
      handle = await openChat(this.group, this.#path, TO_ADD);
    } catch (error) {
      return { outcome: refusalOf(error) };
    }
    let wrong: unknown;
    let begun = false;
    let size: number | undefined;
    try {
      if ((await handle.stat()).size !== this.#length) {
        return this.#end('conflict');
      }
      begun = true;
      await writeAtOnce(handle, next.added);
      await handle.datasync();
      size = (await handle.stat()).size;
    } catch (error) {
      wrong = error;
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (size === undefined) {
      const why = refusalOf(wrong);
      if (!begun) {
        return { outcome: why };
      }
      // Some of the lines may be in the file: it goes back to where it ended.
      const cut = await this.#cut(this.#length, this.#length + next.added.length);
      const told = why === 'full' ? 'full' : 'failed';
      return cut === undefined ? { outcome: told } : this.#end(told);
    }
    if (size !== next.content.bytes) {
      // Something else wrote at the same moment. Which bytes are whose is not known here.
      return this.#end('conflict');
    }
    this.#content = next.content;
    this.#length = size;
    return { outcome: 'done', value: this };
  }

  /**
   * Cuts off what follows the last good line, when the length of the file is
   * one that this writer can have left: from `least` to `most`. Any other
   * length means that something else wrote. Gives why it could not.
   */
  async #cut(least: number, most: number): Promise<ChatFileRefusal | undefined> {
    const { bytes } = this.#content;
    let handle: FileHandle;
    try {
      handle = await openChat(this.group, this.#path, TO_CUT);
    } catch (error) {
      return refusalOf(error);
    }
    try {
      const { size } = await handle.stat();
      if (size < least || size > most) {
        return this.#end('conflict').outcome;
      }
      await handle.truncate(bytes);
      await handle.datasync();
      this.#length = bytes;
      return undefined;
    } catch {
      return this.#end('failed').outcome;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Nothing is written to the file from here again. */
  #end(why: ChatFileRefusal): { readonly outcome: ChatFileRefusal } {
    this.#over ??= why;
    return { outcome: why };
  }
}
