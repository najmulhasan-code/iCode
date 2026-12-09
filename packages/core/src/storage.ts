import { posix, win32 } from 'node:path';

// Where the saved chats of this machine are, and whether the engine may
// use that place.
//
// The place is privileged configuration. It is given once, by the
// extension host, which derives it from the storage folder VS Code gives
// the extension. That it is derived so is the host's part of the contract:
// nothing here can prove whose folder a path leads to. What is checked here
// is what a path and a disk can show.
//
// The database is not in the given folder itself but in a folder inside
// it with a fixed name, and it is used only when the database there says
// of itself that it is iCode's (chatDb.ts).

/** Why saved chats cannot be used here. No reason names a path. */
export type StorageRefusal =
  /** The folder is not named by a whole path of this system. */
  | 'root-not-absolute'
  /** The folder is named in a form that leads to another machine or a device. */
  | 'root-network'
  /** Nothing is there, or what is there is a file or a link. */
  | 'root-not-a-folder'
  /** Where the store must be, a file or a link is. */
  | 'store-not-a-folder'
  /** The database there is another program's. */
  | 'store-not-ours'
  /** The workspace is not named by 64 hexadecimal digits. */
  | 'workspace'
  /** The runtime has no SQLite, or it cannot be loaded. */
  | 'sqlite-unavailable'
  /** The SQLite of the runtime is older than the store is used with. */
  | 'sqlite-too-old'
  /** Where the database or a file beside it must be, a folder or a link is. */
  | 'store-not-a-file'
  /** The database is of a newer iCode than this one. */
  | 'store-newer'
  /** A file is there that says of itself neither that it is iCode's nor whose it is. */
  | 'store-unidentified'
  /** The database is iCode's and is not whole, or cannot be read as a database. */
  | 'store-damaged'
  /** The database could not be set to write as the store needs. */
  | 'store-settings'
  /** Another connection held the database for longer than is waited. */
  | 'store-busy'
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
