// What an ended turn did to each of its files: the files, what one held before,
// and its changed lines.
import { type TurnFile, isTurnFile } from './turnFiles.js';
import { isCount, isRecord } from './valueChecks.js';

/**
 * Request from a client: what each file kept of one ended turn was before the
 * turn and is now, and how many of its lines the turn changed. Nothing is
 * changed.
 */
export const CHAT_TURN_REVIEW_METHOD = 'chat/turnReview';

/**
 * Request from a client: what one file kept of a turn held before the turn,
 * to be shown beside what it holds now.
 */
export const CHAT_TURN_FILE_METHOD = 'chat/turnFile';

/** Request from a client: the lines a turn changed in one of its files. */
export const CHAT_TURN_LINES_METHOD = 'chat/turnLines';

/** The most files one answer of `chat/turnReview` names. */
export const MAX_REVIEW_FILES = 200;

/**
 * The most bytes of one side of a file that are shown. Sent in base64,
 * this much stays well inside one line of the connection.
 */
export const MAX_REVIEW_FILE_BYTES = 8 * 1024 * 1024;

/** The most characters of a reason a side of a file is not shown. */
const MAX_REVIEW_WHY = 1024;

/** The most lines, and the most characters of them, one answer of `chat/turnLines` gives. */
export const MAX_SHOWN_LINES = 2000;
export const MAX_SHOWN_CHARS = 200_000;

/** A plain file, with its size and whether it reads as text. */
export interface ReviewedFile {
  readonly state: 'file';
  readonly size: number;
  readonly text: boolean;
}

/** What a file held before the turn. Content that is missing is never taken for absence. */
export type ReviewBefore =
  | ReviewedFile
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly why: string };

/** What is at the file's path now. A path that cannot be looked at safely is `unsafe`. */
export type ReviewNow =
  ReviewedFile | { readonly state: 'absent' } | { readonly state: 'unsafe'; readonly why: string };

/** What a turn did to a file. */
const FILE_CHANGES = ['new', 'edited', 'deleted'] as const;
export type FileChange = (typeof FILE_CHANGES)[number];

/** How many lines a turn put into a file and took out of it. */
export interface LineCount {
  readonly added: number;
  readonly removed: number;
}

export interface ReviewFile extends TurnFile {
  readonly change: FileChange;
  /**
   * How the file at the end of the turn differs from the one before it,
   * whatever happened to it since. What the person saved into it while the
   * turn ran is counted too. Left out when it is not known, such as for a
   * file that is no text.
   */
  readonly lines?: LineCount;
  readonly before: ReviewBefore;
  readonly now: ReviewNow;
}

export interface ChatTurnParams {
  readonly conversationId: string;
  /** The id of the chat request whose turn is asked about. */
  readonly requestId: string | number;
}

export interface ChatTurnReviewResult {
  /** In the order of the folders, and by path in each. */
  readonly files: readonly ReviewFile[];
  /** How many files of the turn are not named: past the most one answer names, or with a name that cannot be told. */
  readonly more: number;
}

/** Asks for one file, named as `chat/turnReview` named it. */
export interface ChatTurnFileParams extends ChatTurnParams, TurnFile {}

export interface ChatTurnFileResult {
  /** The bytes the file held before the turn, in base64. */
  readonly content: string;
}

/** One line of a change, without its line end. */
export interface ChangedLine {
  readonly kind: 'context' | 'removed' | 'added';
  /** Its number from 1: in the file as it became for a line that was put in, and as it was for any other. */
  readonly number: number;
  readonly text: string;
}

export interface ChatTurnLinesResult extends LineCount {
  /** The changed lines from top to bottom, in stretches that lie apart, with a few lines around each. */
  readonly parts: readonly (readonly ChangedLine[])[];
  /** Set when there is more than one answer gives. The first of it is given. */
  readonly cut?: true;
}

const isWhy = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_REVIEW_WHY;

function isSide(value: unknown, missing: 'unavailable' | 'unsafe'): boolean {
  if (!isRecord(value)) {
    return false;
  }
  if (value.state === 'file') {
    return isCount(value.size) && typeof value.text === 'boolean';
  }
  return value.state === 'absent' || (value.state === missing && isWhy(value.why));
}

const isLineCount = (value: unknown): value is LineCount =>
  isRecord(value) && isCount(value.added) && isCount(value.removed);

export function isChatTurnParams(value: unknown): value is ChatTurnParams {
  return (
    isRecord(value) &&
    typeof value.conversationId === 'string' &&
    value.conversationId !== '' &&
    (typeof value.requestId === 'string' ||
      (typeof value.requestId === 'number' && Number.isFinite(value.requestId)))
  );
}

export function isChatTurnReviewResult(value: unknown): value is ChatTurnReviewResult {
  if (
    !isRecord(value) ||
    !isCount(value.more) ||
    !Array.isArray(value.files) ||
    value.files.length > MAX_REVIEW_FILES
  ) {
    return false;
  }
  // Walked one by one: a gap in the list is then met as what is no file.
  for (const file of value.files as unknown[]) {
    if (!isTurnFile(file)) {
      return false;
    }
    const { change, lines, before, now } = file as Partial<Record<keyof ReviewFile, unknown>>;
    if (
      !FILE_CHANGES.includes(change as FileChange) ||
      (lines !== undefined && !isLineCount(lines)) ||
      !isSide(before, 'unavailable') ||
      !isSide(now, 'unsafe')
    ) {
      return false;
    }
  }
  return true;
}

export function isChatTurnFileParams(value: unknown): value is ChatTurnFileParams {
  return isChatTurnParams(value) && isTurnFile(value);
}

export function isChatTurnFileResult(value: unknown): value is ChatTurnFileResult {
  return (
    isRecord(value) &&
    typeof value.content === 'string' &&
    // Base64 of at most the bytes that are shown.
    value.content.length <= Math.ceil(MAX_REVIEW_FILE_BYTES / 3) * 4 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value.content)
  );
}

function isChangedLine(value: unknown): value is ChangedLine {
  return (
    isRecord(value) &&
    (value.kind === 'context' || value.kind === 'removed' || value.kind === 'added') &&
    isCount(value.number) &&
    value.number > 0 &&
    typeof value.text === 'string'
  );
}

export function isChatTurnLinesResult(value: unknown): value is ChatTurnLinesResult {
  if (!isLineCount(value) || !isRecord(value) || !Array.isArray(value.parts)) {
    return false;
  }
  const parts = value.parts as unknown[];
  let lines = 0;
  for (const part of parts) {
    if (!Array.isArray(part)) {
      return false;
    }
    lines += part.length;
    if (lines > MAX_SHOWN_LINES || ![...(part as unknown[])].every(isChangedLine)) {
      return false;
    }
  }
  return value.cut === undefined || value.cut === true;
}
