import { createHash } from 'node:crypto';
import type { StorageConfig } from '@icode/protocol';

/**
 * Where the core may keep what it saves for the folders that are open: the
 * folder the editor gives this extension, and a name for this set of
 * folders. The name is a hash, so that what is kept for one project is
 * found again for the same project, and is apart from every other. The
 * order in which the folders are listed does not change it.
 *
 * @param root The storage folder, which must be there.
 * @param folders The open folders on this disk, as whole paths.
 */
export function storageConfig(root: string, folders: readonly string[]): StorageConfig {
  const identity = JSON.stringify([...folders].sort());
  return { root, workspace: createHash('sha256').update(identity).digest('hex') };
}
