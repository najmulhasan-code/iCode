import { posix, win32 } from 'node:path';
import { Store, StoreRefusal } from './store.js';
import { type StoreFiles, hasCode } from './storeFiles.js';

// Where the saved chats of this machine are, and whether the engine may
// use that place.
//
// The place is privileged configuration. It is given once, by the
// extension host, which derives it from the storage folder VS Code gives
// the extension. That it is derived so is the host's part of the contract:
// nothing here can prove whose folder a path leads to. What is checked here
// is what a path and a disk can show.
//
// The store is not the given folder but one folder inside it, with a fixed
// name, that is recognizably the engine's own: it holds a small record the
// engine writes when it makes the folder. The store removes whole folders
// of lower generations, so it is never opened on a folder that holds
// something and does not hold that record.

/** The folder of the store inside the folder that is given. */
export const STORE_FOLDER = 'saved-chats';
/** The file that says a folder is a store of iCode. */
export const OWNER_FILE = 'icode-store';
/** The format of that file. */
export const OWNER_FORMAT = 1;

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
  /** A folder with the name of the store holds something and is not marked as iCode's. */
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

export interface StorageOptions {
  readonly files: StoreFiles;
  /** The storage folder of the extension, as the extension host gives it. */
  readonly root: string;
  /** The hash of the identity of the workspace: 64 hexadecimal digits. */
  readonly workspace: string;
  readonly app?: string;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** The system whose form of a path counts. By default the one this runs on. */
  readonly platform?: string;
  /** Waits before the record of another engine is looked for again. */
  readonly pause?: () => Promise<void>;
}

/** How often the record is looked for again while another engine may be writing it. */
const LOOKS = 5;

const ownerRecord = (): Uint8Array =>
  new TextEncoder().encode(`${JSON.stringify({ format: OWNER_FORMAT })}\n`);

function isOwnerRecord(bytes: Uint8Array): boolean {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as { format?: unknown }).format === OWNER_FORMAT
    );
  } catch {
    return false;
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

/**
 * Opens the store of saved chats for one workspace, in the folder
 * `saved-chats` inside the given one.
 *
 * The given folder must be there and be a folder: the engine does not make
 * it. The folder of the store is made when it is not there, with the record
 * that says it is iCode's. One that is there is used when it holds that
 * record, or when it is empty, as a start that stopped between the two
 * steps leaves it: then the record is written. One that holds anything
 * else and no record is refused, and nothing in it is touched.
 *
 * Before the store is given, the record and the folders it is in are
 * forced to disk by this call, whoever wrote the record.
 *
 * @throws StorageRefused with the reason, which names no path.
 */
export async function openStore(options: StorageOptions): Promise<Store> {
  const { files, workspace, app, now, newId } = options;
  const given = checkedRoot(options.root, options.platform ?? process.platform);
  const root = itself(given);
  const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const home = inside(given, STORE_FOLDER);
  const owner = inside(home, OWNER_FILE);
  let store: Store;
  try {
    store = new Store({
      files,
      root: home,
      workspace,
      ...(app === undefined ? {} : { app }),
      ...(now === undefined ? {} : { now }),
      ...(newId === undefined ? {} : { newId }),
    });
  } catch (error) {
    if (error instanceof StoreRefusal) {
      throw new StorageRefused('workspace');
    }
    throw error;
  }
  try {
    if ((await files.kind(root)) !== 'folder') {
      throw new StorageRefused('root-not-a-folder');
    }
    try {
      await files.makeFolder(home);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) {
        throw error;
      }
    }
    if ((await files.kind(home)) !== 'folder') {
      throw new StorageRefused('store-not-a-folder');
    }
    for (let look = 0; ; look += 1) {
      if (look > LOOKS) {
        throw new StorageRefused('store-not-ours');
      }
      const kind = await files.kind(owner);
      if (kind === 'file' && isOwnerRecord(await files.read(owner))) {
        // Forced by everyone who relies on it: the engine that wrote it may
        // not have forced it yet, or may fail to, and a chat must not rest
        // on a record that a power cut can still take away.
        await files.forceFile(owner);
        await files.forceFolder(home);
        await files.forceFolder(root);
        break;
      }
      if (kind === undefined && (await files.list(home)).length === 0) {
        // New, or left so by a start that stopped here. Another engine may
        // write the record at the same moment, and then it is the same one.
        try {
          await files.writeNew(owner, ownerRecord());
        } catch (error) {
          if (!hasCode(error, 'EEXIST')) {
            throw error;
          }
        }
        continue;
      }
      // Something is there and the record is not, or is not whole: another
      // engine may be in the middle of writing it. It is looked for again
      // a few times, and then the folder is taken as not iCode's.
      await pause();
    }
  } catch (error) {
    if (error instanceof StorageRefused) {
      throw error;
    }
    const code = (error as { code?: unknown } | null)?.code;
    throw new StorageRefused('failed', typeof code === 'string' ? code : undefined);
  }
  return store;
}
