import { posix, win32 } from 'node:path';

// Where iCode keeps its own files on this machine, and whether the engine may
// use that place.
//
// The place is privileged configuration. It is given once, by the extension
// host: a folder of the person, and never one that a page or a project names.
// What is checked here is what a path and a disk can show.

/** Why saved chats cannot be used here. No reason names a path. */
export type StorageRefusal =
  /** The folder is not named by a whole path of this system. */
  | 'root-not-absolute'
  /** The folder is named in a form that leads to another machine or a device. */
  | 'root-network'
  /** What is there is a file, or a link that leads nowhere. */
  | 'root-not-a-folder'
  /** Where the folder of the chats must be, a file or a link is. */
  | 'store-not-a-folder'
  /** The disk failed while the place was looked at or made. */
  | 'failed';

/** Saved chats cannot be used with what was given. */
export class StorageRefused extends Error {
  /**
   * @param why The reason, which names no path.
   * @param code The code of the failure of the disk, when that is the reason.
   */
  constructor(
    readonly why: StorageRefusal,
    readonly code?: string,
  ) {
    super(`saved chats cannot be used here: ${why}`);
    this.name = 'StorageRefused';
  }
}

/**
 * The given folder in the form the store joins names to: with forward
 * slashes and none at its end.
 *
 * @throws StorageRefused when it is no whole path of this system, or leads elsewhere.
 */
export function checkedRoot(root: unknown, platform: string): string {
  if (typeof root !== 'string' || root === '' || root.includes('\0')) {
    throw new StorageRefused('root-not-absolute');
  }
  if (platform !== 'win32') {
    if (!posix.isAbsolute(root)) {
      throw new StorageRefused('root-not-absolute');
    }
    return root.replace(/\/+$/, '');
  }
  // Two separators at the start name another machine or a device.
  if (/^[\\/]{2}/.test(root)) {
    throw new StorageRefused('root-network');
  }
  // A drive and a separator: a path that begins with one separator alone
  // depends on the drive the process happens to be on.
  if (!win32.isAbsolute(root) || !/^[A-Za-z]:[\\/]/.test(root)) {
    throw new StorageRefused('root-not-absolute');
  }
  return root.replaceAll('\\', '/').replace(/\/+$/, '');
}

/**
 * A name in a folder. The root of a system or of a drive, which is left
 * without a separator at its end above, gets its separator back here: `D:`
 * alone would be a folder that depends on where the process stands.
 */
export const inside = (folder: string, name: string): string => `${folder}/${name}`;
export const itself = (folder: string): string =>
  /^([A-Za-z]:)?$/.test(folder) ? `${folder}/` : folder;
