import type { ChatTurnLinesResult, FileChange, LineCount } from '@icode/protocol';

// The files a reply changed, as the page shows them.
// This file has no dependency on Node or on VS Code: the page, which runs
// in a browser, uses it as the extension does.

/** What a reply changed in the person's files, as a chat says it in one line under the reply. */
export interface ChangesNote {
  /** How many files the reply changed, as the engine counted them: also those a command changed. */
  readonly files: number;
  /** The names of the first of them. */
  readonly named: readonly string[];
  /** The number the page asks about the changes by. Left out when nothing can be asked. */
  readonly key?: number;
  /**
   * The files, once the engine has said what became of each: that takes a
   * moment after the reply has ended. The page names a file by its place here.
   */
  readonly list?: readonly ChangedFile[];
  /** How many files the list does not name, when it does not name them all. */
  readonly more?: number;
}

/** One file a reply changed. */
export interface ChangedFile {
  /** From its folder, with `/` between the names. */
  readonly path: string;
  /** The name of its folder, when the files are of more than one. */
  readonly folder?: string;
  readonly change: FileChange;
  /** How many lines the reply put in and took out. Left out when that is not known, such as for a picture. */
  readonly lines?: LineCount;
}

/** The lines a reply changed in one file, or why they are not given, in words. */
export type ChangedLines = ChatTurnLinesResult | { readonly why: string };

/** Whether a value is a count: a whole number that is not negative. */
export const isAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isLineCount = (value: unknown): value is LineCount => {
  const { added, removed } = (value ?? {}) as Record<string, unknown>;
  return isAmount(added) && isAmount(removed);
};

function isChangedFile(value: unknown): value is ChangedFile {
  const { path, folder, change, lines } = (value ?? {}) as Record<string, unknown>;
  return (
    typeof path === 'string' &&
    (folder === undefined || typeof folder === 'string') &&
    (change === 'new' || change === 'edited' || change === 'deleted') &&
    (lines === undefined || isLineCount(lines))
  );
}

/** Whether a value from the extension is the changed lines of a file, or why there are none. */
export function isChangedLines(value: unknown): value is ChangedLines {
  const { why, parts } = (value ?? {}) as Record<string, unknown>;
  return typeof why === 'string' || (isLineCount(value) && Array.isArray(parts));
}

/** Whether a value from the extension is a note of what a reply changed. */
export function isChangesNote(value: unknown): value is ChangesNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { files, named, key, list, more } = value as Record<string, unknown>;
  return (
    typeof files === 'number' &&
    Array.isArray(named) &&
    named.every((name) => typeof name === 'string') &&
    (key === undefined || isAmount(key)) &&
    (list === undefined || (Array.isArray(list) && list.every(isChangedFile))) &&
    (more === undefined || isAmount(more))
  );
}
