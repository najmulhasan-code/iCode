import { randomBytes } from 'node:crypto';
import type { ConnectionHost } from './connections';

/** Not named as a saved key is, so it is never listed as one. */
const NAME = 'icode.accountSecret';

/**
 * Gives the random text the core names accounts with in saved chats. It is
 * made once and kept in the secret storage of the editor, beside the keys.
 *
 * It is read anew each time, so that two windows which each made one at the
 * same moment soon use the same. Without a storage that works there is none,
 * and saved chats then go on without their thinking.
 */
export function keptSecret(
  secrets: Pick<ConnectionHost['secrets'], 'get' | 'store'>,
): () => Promise<string | undefined> {
  const read = async (): Promise<string | undefined> => {
    const kept = await secrets.get(NAME);
    if (kept !== undefined && kept !== '') {
      return kept;
    }
    await secrets.store(NAME, randomBytes(32).toString('hex'));
    return secrets.get(NAME);
  };
  let reading: Promise<string | undefined> | undefined;
  return () => {
    // Two chats that ask at once get one answer, and make one secret.
    reading ??= read()
      .catch(() => undefined)
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };
}
