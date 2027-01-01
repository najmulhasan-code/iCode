import { posix, win32 } from 'node:path';

/**
 * Whether a file of the workspace is among the files that are open in the
 * editor with changes that are not saved. `dirty` holds the full paths of
 * those files. `root` is a folder of the workspace and `path` the path of
 * the file from it, with forward slashes, as the engine names a file.
 *
 * Names are compared as the platform compares them: without regard to case
 * on Windows and macOS. A file that is open under another name for the same
 * file, as through a link, is not found.
 */
export function isOpenUnsaved(
  dirty: readonly string[],
  root: string,
  path: string,
  platform: string = process.platform,
): boolean {
  const paths = platform === 'win32' ? win32 : posix;
  const fold = (name: string): string => {
    const full = paths.normalize(name);
    return platform === 'win32' || platform === 'darwin' ? full.toLowerCase() : full;
  };
  const wanted = fold(paths.resolve(root, path));
  return dirty.some((name) => fold(name) === wanted);
}
