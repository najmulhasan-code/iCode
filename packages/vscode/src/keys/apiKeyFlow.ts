import type { ModelProvider } from '@icode/protocol';
import type { ConnectionInfo } from './connections';
import {
  ANTHROPIC_ADDRESS,
  KNOWN_SERVERS,
  type KeyPlace,
  OPENAI_ADDRESS,
  addressProblem,
  hostOf,
  keyServer,
  keyWords,
  placeAddress,
  writtenAddress,
} from './keyRules';
import { keyOwner } from '../panelProtocol';

// How a key a person typed is saved. The key is typed in the form of the
// panel, which says while it is typed where the key will be sent. What the
// page then sends is checked here again by the same rules, and it is here
// that the place of a key is decided: a page is never taken at its word.

/** What saving a key needs. */
export interface KeySaveHost {
  /** Saves the key for the address as a record of its own. */
  add(
    provider: ModelProvider,
    address: string,
    key: string,
    name?: string,
  ): Promise<ConnectionInfo>;
  warn(message: string): void;
}

/**
 * Saves a key for the place it belongs to.
 *
 * A key that is recognised goes to the company it is of, at that company's
 * own address, whatever else was said with it. A key that is not
 * recognised is saved only with a place the person chose: OpenAI, a
 * provider named in the form, which has its own fixed address, or a server
 * whose address may take a key. Nothing that was saved before is changed.
 *
 * @returns The saved key, or nothing when none was saved.
 */
export async function saveKey(
  host: KeySaveHost,
  typed: string,
  place?: KeyPlace,
  typedAddress?: string,
  name?: string,
): Promise<ConnectionInfo | undefined> {
  const key = typed.trim();
  if (!keyWords(key).ok) {
    return undefined;
  }
  const owner = keyOwner(key);
  const known = keyServer(key);
  let provider: ModelProvider;
  let address: string;
  if (owner === 'anthropic') {
    provider = 'anthropic';
    address = ANTHROPIC_ADDRESS;
  } else if (owner === 'openai') {
    provider = 'openai-compatible';
    address = OPENAI_ADDRESS;
  } else if (known !== undefined) {
    provider = 'openai-compatible';
    address = KNOWN_SERVERS[known].address;
  } else if (place === undefined) {
    return undefined;
  } else {
    provider = place === 'anthropic-server' ? 'anthropic' : 'openai-compatible';
    const fixed = placeAddress(place);
    if (fixed !== undefined) {
      address = fixed;
    } else {
      if (typedAddress === undefined || addressProblem(typedAddress) !== undefined) {
        return undefined;
      }
      address = writtenAddress(typedAddress);
    }
  }
  try {
    // A name is only what a person reads. One that no key may have is left
    // out by what saves it, and so is one that is the key or a part of it.
    const typedName = name?.trim() ?? '';
    const safe = typedName !== '' && !key.includes(typedName) && !typedName.includes(key);
    return await host.add(provider, address, key, safe ? typedName : undefined);
  } catch {
    host.warn(`The key for ${hostOf(address)} could not be saved.`);
    return undefined;
  }
}

/**
 * Runs a look-up each time it is asked to, and passes on only the answer
 * of the latest run: an earlier one that answers late is dropped. A
 * look-up that fails passes nothing on, and is told of when it is the latest.
 */
export function latestOnly<T>(
  look: () => Promise<T>,
  pass: (found: T) => void,
  failed: () => void = () => undefined,
): () => void {
  let latest = 0;
  return () => {
    latest += 1;
    const mine = latest;
    look().then(
      (found) => {
        if (mine === latest) {
          pass(found);
        }
      },
      () => {
        if (mine === latest) {
          failed();
        }
      },
    );
  };
}
