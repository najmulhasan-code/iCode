import { join } from 'node:path';
import type { StorageConfig } from '@icode/protocol';

/**
 * Where the core keeps its own files, and for which folders. They are in the
 * home folder of the person, and not in a folder of the editor, so that the
 * chats stay when the extension is removed and every editor finds the same.
 *
 * @param chosen The folder named by `ICODE_HOME`, when that is set.
 * @param home The home folder of the person.
 * @param folders The open folders on this disk, as whole paths.
 * @param spelledAs Gives a folder as the disk spells it, so that one project
 *   has one name however the editor was given its path.
 */
export async function storageConfig(
  chosen: string | undefined,
  home: string,
  folders: readonly string[],
  spelledAs: (folder: string) => Promise<string>,
): Promise<StorageConfig> {
  return {
    root: chosen === undefined || chosen === '' ? join(home, '.icode') : chosen,
    folders: await Promise.all(folders.map((folder) => spelledAs(folder).catch(() => folder))),
  };
}
