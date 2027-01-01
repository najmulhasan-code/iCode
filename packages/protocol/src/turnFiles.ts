// Files of the workspace as messages name them, and the checks of such names.
import { isRecord } from './valueChecks.js';

/** A file of the workspace, named as the engine names it. */
export interface TurnFile {
  /** The folder of the workspace the file is in, as the client gave it. */
  readonly root: string;
  /** The path of the file from that folder, with forward slashes. */
  readonly path: string;
}

/** The most characters of the folder and of the path of a change. */
export const MAX_CHANGE_PATH = 4096;

/** Whether a text is a path from a folder: forward slashes, no way up or out, no drive. */
export function isPathFromFolder(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.length <= MAX_CHANGE_PATH &&
    !/[\r\n\0\\]/.test(value) &&
    !value.startsWith('/') &&
    !/^[A-Za-z]:/.test(value) &&
    value.split('/').every((name) => name !== '' && name !== '.' && name !== '..')
  );
}

/** The most files of a turn that are kept, so that they can be put back. */
export const MAX_UNDONE_FILES = 10_000;

export function isTurnFile(value: unknown): value is TurnFile {
  return (
    isRecord(value) &&
    typeof value.root === 'string' &&
    value.root !== '' &&
    value.root.length <= MAX_CHANGE_PATH &&
    isPathFromFolder(value.path)
  );
}

/** Whether a value is a list of files of a turn, of a length that is allowed. */
export function isTurnFiles(value: unknown): value is readonly TurnFile[] {
  if (!Array.isArray(value) || value.length > MAX_UNDONE_FILES) {
    return false;
  }
  // Walked one by one: a gap in the list is then met as what is no file.
  for (const file of value as unknown[]) {
    if (!isTurnFile(file)) {
      return false;
    }
  }
  return true;
}
