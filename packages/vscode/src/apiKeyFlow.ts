import type { ModelProvider } from '@icode/protocol';
import { type KeyPlace, keyOwner } from './panelProtocol';

/** The providers as a person reads them. */
export const PROVIDER_NAMES: Readonly<Record<ModelProvider, string>> = {
  anthropic: 'Anthropic',
  'openai-compatible': 'OpenAI or a compatible server',
};

/** The longest key and the longest address that are taken. */
const MAX_KEY = 512;
const MAX_ADDRESS = 2048;

/** What saving a key needs of the editor. */
export interface KeySaveHost {
  /** The provider in use, and the address and the model of the person's own settings. */
  settings(): { provider: ModelProvider; model?: string; baseUrl?: string };
  /** Removes the saved key of a provider. */
  forget(provider: ModelProvider): PromiseLike<void>;
  /**
   * Makes a provider and an address the ones in use, in the person's own
   * settings, and takes the model out of them: it was for what was in use
   * before. Without an address, the provider's own is used.
   */
  pointAt(provider: ModelProvider, baseUrl: string | undefined): PromiseLike<void>;
  store(provider: ModelProvider, key: string): PromiseLike<void>;
  tell(message: string): void;
  warn(message: string): void;
}

/** What is wrong with the address of a server a person typed, or nothing. */
export function addressProblem(typed: string): string | undefined {
  const address = typed.trim();
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'The address of a server begins with https:// or http://.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'The address of a server begins with https:// or http://.';
  }
  if (
    address.length > MAX_ADDRESS ||
    url.username !== '' ||
    url.password !== '' ||
    address.includes('?') ||
    address.includes('#')
  ) {
    return 'The address of a server holds no user name, password, query or fragment.';
  }
  return undefined;
}

/** The host of an address, and never more of it: a path could hold a name. */
function hostOf(address: string): string {
  try {
    return new URL(address).host;
  } catch {
    return 'the server';
  }
}

/**
 * Saves a key the person gave, for the place it belongs to.
 *
 * A key is sent to the address the settings name, so the place is settled
 * before the key is kept. A key that is recognised goes to the company it
 * is of, at that company's own address. A key that is not recognised goes
 * nowhere until the person has said where it belongs: to OpenAI, or to a
 * server whose address they give. A key that is recognised as one
 * company's is never sent to the other.
 *
 * When the provider or the address is another one than was in use, the key
 * that was saved for that provider is removed first, then the settings are
 * changed, then the new key is kept. So at no moment is a key in place for
 * an address it was not given for, also when a step fails.
 *
 * @returns Whether the key was saved.
 */
export async function saveKey(host: KeySaveHost, typed: string, place: KeyPlace): Promise<boolean> {
  const key = typed.trim();
  if (key === '') {
    return false;
  }
  if (key.length > MAX_KEY || /\s/.test(key)) {
    host.warn('An API key is one word without spaces. The key was not saved.');
    return false;
  }
  const owner = keyOwner(key);
  let provider: ModelProvider;
  let baseUrl: string | undefined;
  let name: string;
  if (place.kind === 'server') {
    const problem = addressProblem(place.address);
    if (problem !== undefined) {
      host.warn(`${problem} The key was not saved.`);
      return false;
    }
    provider = 'openai-compatible';
    baseUrl = place.address.trim();
    name = hostOf(baseUrl);
  } else if (owner === 'anthropic') {
    if (place.kind === 'openai') {
      host.warn('This is a key of Anthropic, so it was not saved for OpenAI.');
      return false;
    }
    provider = 'anthropic';
    name = 'Anthropic';
  } else if (owner === 'openai' || place.kind === 'openai') {
    provider = 'openai-compatible';
    name = 'OpenAI';
  } else {
    host.warn('iCode does not recognise this key. Say where it belongs, and it will be saved.');
    return false;
  }
  const before = host.settings();
  const moved = provider !== before.provider || baseUrl !== before.baseUrl;
  if (moved) {
    try {
      await host.forget(provider);
      await host.pointAt(provider, baseUrl);
    } catch {
      host.warn(
        'Your settings could not be changed, so the key was not saved. Look at the settings "icode.provider", "icode.baseUrl" and "icode.model": some may have been cleared.',
      );
      return false;
    }
  }
  try {
    await host.store(provider, key);
  } catch {
    host.warn(`The API key for ${name} could not be saved in the secret storage of VS Code.`);
    return false;
  }
  host.tell(
    `The API key for ${name} is saved.${
      moved && before.model !== undefined
        ? ' The model in your settings was for what was in use before and was cleared.'
        : ''
    }`,
  );
  return true;
}

/**
 * Runs a look-up each time it is asked to, and passes on only the answer
 * of the latest run: an earlier one that answers late is dropped. A
 * look-up that fails passes nothing on.
 */
export function latestOnly<T>(look: () => Promise<T>, pass: (found: T) => void): () => void {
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
      () => undefined,
    );
  };
}
