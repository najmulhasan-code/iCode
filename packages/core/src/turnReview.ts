import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { MAX_REVIEW_FILE_BYTES, type ReviewBefore, type ReviewNow } from '@icode/protocol';

// What a review of a turn's changes needs beside what the keepers hold:
// whether bytes read as text, and what is at a path now, looked at by the
// same rules that guard taking a turn back.

/** How many bytes from the start of a file decide whether it reads as text. */
export const TEXT_PROBE_BYTES = 8 * 1024;

/** The most bytes from before the turns that one review reads in all. */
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
export const NAME_NOT_READ = 'its name cannot be read';
export const LEFT_OUT_BEFORE = 'it was left out of what was kept before the message';

/** What a keeper says of a turn's files before it, for a review. */
export interface KeptReview {
  readonly stamp: string;
  readonly files: readonly {
    readonly folder: string;
    readonly path: string;
    readonly uncertain?: true;
    readonly before: ReviewBefore;
  }[];
  /** How many files are not named, past the most one review names. */
  readonly more: number;
}

/** The bytes a file held before a turn, or why they are not given. */
export type BeforeBytes =
  Uint8Array | 'running' | 'nothing-kept' | 'out-of-date' | { readonly why: string };

/**
 * The side from before of a file whose bytes are at hand, within the most
 * one file and one review show. `budget` is what is left of the review's
 * bytes, and is lowered by what this file takes.
 */
export function beforeOfBytes(bytes: Uint8Array, budget: { left: number }): ReviewBefore {
  if (bytes.length > MAX_REVIEW_FILE_BYTES) {
    return { state: 'unavailable', why: TOO_LARGE_TO_SHOW };
  }
  if (bytes.length > budget.left) {
    return { state: 'unavailable', why: PAST_WHAT_IS_SHOWN };
  }
  budget.left -= bytes.length;
  return { state: 'file', size: bytes.length, text: isText(bytes) };
}
