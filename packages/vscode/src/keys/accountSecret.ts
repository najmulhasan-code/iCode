import { randomBytes } from 'node:crypto';
import type { ModelProvider } from '@icode/protocol';
import type { ConnectionHost } from './connections';

/** Not named as a saved key is, so it is never listed as one. */
const NAME = 'icode.accountSecret';

/** How long a message waits for the storage. Without an answer it goes on. */
const WAIT_MS = 1500;

/**
 * Gives the random text the core names accounts with in saved chats. It is
 * made once and kept in the secret storage of the editor, beside the keys.
 *
 * It is read anew each time, so that two windows which each made one at the
 * same moment soon use the same. When a read fails or takes too long, the
 * last one stays in use: another would leave out the thinking of a reply.
 * With none so far there is none, and a chat goes on without its thinking
 * after a restart. Only for the format whose saved chats name an account.
 */
export function keptSecret(
  secrets: Pick<ConnectionHost['secrets'], 'get' | 'store'>,
): (provider: ModelProvider) => Promise<string | undefined> {
  let last: string | undefined;
  const read = async (): Promise<string | undefined> => {
    const kept = await secrets.get(NAME);
    if (kept !== undefined && kept !== '') {
      return kept;
    }
    // The same text is stored again when an earlier try is not known to have worked.
    last ??= randomBytes(32).toString('hex');
    await secrets.store(NAME, last);
    // Another window can have stored its own meanwhile. What is there now counts.
    return secrets.get(NAME);
  };
  const readInTime = async (): Promise<string | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
      }, WAIT_MS);
    });
    try {
      last = (await Promise.race([read(), late])) ?? last;
    } catch {
      // The last one stays.
    } finally {
      clearTimeout(timer);
      reading = undefined;
    }
    return last;
  };
  let reading: Promise<string | undefined> | undefined;
  return async (provider) => {
    if (provider !== 'openai-compatible') {
      return undefined;
    }
    // Two chats that ask at once get one answer, and make one secret.
    reading ??= readInTime();
    return reading;
  };
}
