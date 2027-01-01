import { join } from 'node:path';
import type { StorageConfig } from '@icode/protocol';

/**
 * Where the core keeps its own files, and for which folders. They are in the
 * home folder of the person, and not in a folder of the editor, so that the
 * chats stay when the extension is removed and every editor finds the same.
 *
 * A window with no folder open is given storage for no folder: its chats are
 * kept apart from those of every project. A window whose folders are all on
 * another machine or in memory is given none. Its chats would otherwise be
 * listed as chats that belong to no folder, which they do not.
 *
 * @param chosen The folder named by `ICODE_HOME`, when that is set.
 * @param home The home folder of the person.
 * @param open The open folders, as the editor lists them. Those that are not on this disk are left out.
 * @param spelledAs Gives a folder as the disk spells it, so that one project
 *   has one name however the editor was given its path.
 */
export async function storageConfig(
  chosen: string | undefined,
  home: string,
  open: readonly { readonly scheme: string; readonly fsPath: string }[],
  spelledAs: (folder: string) => Promise<string>,
): Promise<StorageConfig | undefined> {
  const folders = open.filter(({ scheme }) => scheme === 'file').map(({ fsPath }) => fsPath);
  if (open.length > 0 && folders.length === 0) {
    return undefined;
  }
  return {
    root: chosen === undefined || chosen === '' ? join(home, '.icode') : chosen,
    folders: await Promise.all(folders.map((folder) => spelledAs(folder).catch(() => folder))),
  };
}
