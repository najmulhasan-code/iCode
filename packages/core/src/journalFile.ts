import { type FileHandle, open } from 'node:fs/promises';
import type { JournalFile } from './journal.js';

/**
 * A journal file on the disk.
 *
 * With `create` the file must not exist yet: two processes that pick the same
 * name cannot both get it. With `reopen` it must exist, and is not created,
 * so a file that was removed is not silently started again.
 *
 * Every write names its place in the file, so the file is not opened in the
 * system's append mode, where the place would be ignored.
 *
 * This is for a file on a local disk. On a network file system, creating a
 * file that must not exist yet may not be one step, and two processes could
 * both succeed.
 *
 * Forcing a file to disk makes its bytes safe, and on some systems not yet
 * its name in the folder: after a power cut a new file can be gone whole.
 * Whoever creates the folder and the file forces the folder to disk as well
 * where the system has that. A file left with only half a header is not a
 * journal and cannot be started again under its name; it is for its maker to
 * remove. Whoever calls this keeps the file it returns and closes it,
 * also when what it does next fails.
 */
export async function openJournalFile(
  path: string,
  how: 'create' | 'reopen',
): Promise<JournalFile> {
  // "x" makes the creation fail when the name exists. "+" allows reading back.
  const handle = await open(path, how === 'create' ? 'wx+' : 'r+', 0o600);
  return fromHandle(handle);
}

function fromHandle(handle: FileHandle): JournalFile {
  return {
    async size() {
      return (await handle.stat()).size;
    },
    async read(position, length) {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      return buffer.subarray(0, bytesRead);
    },
    async write(bytes, position) {
      const { bytesWritten } = await handle.write(bytes, 0, bytes.length, position);
      return bytesWritten;
    },
    async sync() {
      await handle.sync();
    },
    async truncate(length) {
      await handle.truncate(length);
    },
    async close() {
      await handle.close();
    },
  };
}
