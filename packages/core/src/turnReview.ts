import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  type ChatTurnLinesResult,
  type FileChange,
  type LineCount,
  MAX_SHOWN_CHARS,
  MAX_SHOWN_LINES,
  type ReviewBefore,
  type ReviewNow,
} from '@icode/protocol';
import { keptLines, shownLines, wholeLines } from './lineDiff.js';

// What showing a turn's changes needs beside what the keepers hold: whether
// bytes read as text, which lines of a file changed, and what is at a path
// now, looked at by the same rules that guard taking a turn back.

/** How many bytes from the start of a file decide whether it reads as text. */
export const TEXT_PROBE_BYTES = 8 * 1024;

/** The most bytes one review reads in all, of what files held before and after the turn. */
export const MAX_REVIEW_BYTES = 64 * 1024 * 1024;

export const NOT_A_FILE = 'it is not a plain file';
export const THROUGH_A_LINK = 'it is reached through a link or something that is not a folder';
export const OUTSIDE = 'it lies outside its folder';
export const NOT_LOOKED_AT = 'it cannot be looked at';

/**
 * Whether bytes read as text: they start with a byte order mark of UTF-8
 * or UTF-16, or the first of them hold no zero byte, which is the rule the
 * git program uses.
 */
export function isText(bytes: Uint8Array): boolean {
  const [one, two, three] = bytes;
  if ((one === 0xff && two === 0xfe) || (one === 0xfe && two === 0xff)) {
    return true;
  }
  if (one === 0xef && two === 0xbb && three === 0xbf) {
    return true;
  }
  return !bytes.subarray(0, TEXT_PROBE_BYTES).includes(0);
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

/**
 * What is at a path of a folder now. Every folder on the way must be a
 * real folder and no link, the path itself a plain file and no link, and
 * its real place inside the folder. A path that cannot be looked at is
 * `unsafe`, never absent.
 */
export async function nowAt(folder: string, path: string): Promise<ReviewNow> {
  const names = path.split('/');
  let way = folder;
  try {
    for (const name of names.slice(0, -1)) {
      way = join(way, name);
      const found = await lstat(way);
      if (!found.isDirectory()) {
        return { state: 'unsafe', why: THROUGH_A_LINK };
      }
    }
    const file = join(folder, ...names);
    const found = await lstat(file);
    if (!found.isFile()) {
      return { state: 'unsafe', why: NOT_A_FILE };
    }
    const inside = relative(await realpath(folder), await realpath(file));
    // On another drive the way between them is a whole path.
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return { state: 'unsafe', why: OUTSIDE };
    }
    const handle = await open(file, 'r');
    try {
      const start = Buffer.alloc(Math.min(TEXT_PROBE_BYTES, found.size));
      const { bytesRead } = await handle.read(start, 0, start.length, 0);
      return {
        state: 'file',
        size: found.size,
        text: isText(start.subarray(0, bytesRead)),
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Only a path that is not there is absent.
    return codeOf(error) === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'unsafe', why: NOT_LOOKED_AT };
  }
}

export const TOO_LARGE_TO_SHOW = 'it is larger than a review shows';
export const PAST_WHAT_IS_SHOWN = 'the review already holds as much as it shows';
export const NOT_KEPT_BEFORE = 'what it held before is not kept';
export const NOT_OF_TURN = 'it is not a file this message changed';
export const NOT_THERE_BEFORE = 'it was not there before the message';
export const NAME_NOT_READ = 'its name cannot be read';
export const LEFT_OUT = 'it was left out of what is kept';
const NOT_TEXT = 'it is not text';
const TOO_MUCH = 'too much of it changed';

/** What a file held at one end of a turn. Content that is missing is never taken for absence. */
export type KeptSide =
  | { readonly state: 'file'; readonly bytes: Uint8Array }
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly why: string };

/** What a file held before a turn, and when the turn had ended. */
export interface KeptSides {
  /** The folder of the workspace, as the client gave it, and the path from there. */
  readonly folder: string;
  readonly path: string;
  readonly before: KeptSide;
  readonly after: KeptSide;
}

/** What a keeper says of the files of a turn, by folder, and by path in each. */
export interface TurnSides {
  readonly files: readonly KeptSides[];
  /** How many files are not named, past the most one review names. */
  readonly more: number;
}

/** What a turn did to a file. */
export const changeOf = ({ before, after }: KeptSides): FileChange =>
  before.state === 'absent' ? 'new' : after.state === 'absent' ? 'deleted' : 'edited';

/** The side from before as a client is told it: without its content. */
export const beforeOf = ({ before }: KeptSides): ReviewBefore =>
  before.state === 'file'
    ? { state: 'file', size: before.bytes.length, text: isText(before.bytes) }
    : before;

/** The lines of one side, or why they are not given. */
function linesOf(side: KeptSide): string[] | { readonly why: string } {
  if (side.state === 'absent') {
    return [];
  }
  if (side.state === 'unavailable') {
    return { why: side.why };
  }
  const { bytes } = side;
  if (!isText(bytes)) {
    return { why: NOT_TEXT };
  }
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';
  return wholeLines(new TextDecoder(encoding).decode(bytes));
}

/** The lines of a file before and after the turn, and those that stayed, or why they are not given. */
function compared(file: KeptSides) {
  const [before, after] = [linesOf(file.before), linesOf(file.after)];
  if ('why' in before) {
    return before;
  }
  if ('why' in after) {
    return after;
  }
  const kept = keptLines(before, after);
  return kept === undefined
    ? { why: TOO_MUCH }
    : {
        before,
        after,
        kept,
        count: { added: after.length - kept.length, removed: before.length - kept.length },
      };
}

/** How many lines a turn changed in a file, when that is known. */
export function countOf(file: KeptSides): LineCount | undefined {
  const found = compared(file);
  return 'why' in found ? undefined : found.count;
}

/** The lines a turn changed in a file, or why they are not given. */
export function changedLinesOf(file: KeptSides): ChatTurnLinesResult | { readonly why: string } {
  const found = compared(file);
  if ('why' in found) {
    return found;
  }
  const { parts, cut } = shownLines(found.before, found.after, found.kept, {
    lines: MAX_SHOWN_LINES,
    chars: MAX_SHOWN_CHARS,
  });
  return { ...found.count, parts, ...(cut ? { cut } : {}) };
}
