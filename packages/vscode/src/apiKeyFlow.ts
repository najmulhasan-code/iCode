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
  // The key travels with every request. The core refuses the same.
  const host = url.hostname;
  const here =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (url.protocol === 'http:' && !here) {
    return 'The address of a server begins with https://, unless the server is on this computer.';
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
 * server whose address they give. A key of Anthropic is never saved for
 * OpenAI. What is not a key alone, such as a line with a name before the
 * key, is refused.
 *
 * When the provider or the address is another one than was in use, the key
 * that was saved for the provider is removed first, then the settings are
 * changed with the provider first, then the new key is kept. From the
 * removal until the new key is kept, no key is in place for the provider
 * the settings name, so no key is sent to an address it was not given for,
 * also when a step fails.
 *
 * @returns Whether the key was saved.
 */
export async function saveKey(host: KeySaveHost, typed: string, place: KeyPlace): Promise<boolean> {
  const key = typed.trim();
  if (key === '') {
    return false;
  }
  if (key.length > MAX_KEY) {
    host.warn('This is longer than an API key. The key was not saved.');
    return false;
  }
  // A line of a settings file, or a key in quotes, is not a key: what
  // stands around the key would be sent with it, and would hide whose it is.
  // An equals sign is part of a key only at its end.
  if (/[\s"'`]/.test(key) || /=(?!=*$)/.test(key) || /.sk-ant-/.test(key)) {
    host.warn('Paste the key alone, without a name, quotes or spaces. The key was not saved.');
    return false;
  }
  const owner = keyOwner(key);
  if (key.startsWith('sk-admin-') && place.kind !== 'server') {
    host.warn(
      'This is a key for managing an OpenAI account, which no model answers to. The key was not saved.',
    );
    return false;
  }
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
    } catch {
      host.warn(
        `The key that was saved before for ${PROVIDER_NAMES[provider]} could not be removed, so nothing was changed and the new key was not saved.`,
      );
      return false;
    }
    try {
      await host.pointAt(provider, baseUrl);
    } catch {
      host.warn(
        `Your settings could not be changed, so the key was not saved. A key that was saved before for ${PROVIDER_NAMES[provider]} was removed. Look at the settings "icode.provider", "icode.baseUrl" and "icode.model": some may have been changed.`,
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
  // What was set for the place before is gone, and the person is told.
  const gone = [
    // An address the person gave now took the place of the one before, and they know it.
    ...(moved && before.baseUrl !== undefined && baseUrl === undefined ? ['address'] : []),
    ...(moved && before.model !== undefined ? ['model'] : []),
  ];
  host.tell(
    `The API key for ${name} is saved.${
      gone.length === 0
        ? ''
        : ` The ${gone.join(' and the ')} in your settings ${gone.length === 1 ? 'was' : 'were'} for what was in use before and ${gone.length === 1 ? 'was' : 'were'} cleared.`
    }${
      // A key that is recognised goes to its company's own address.
      baseUrl === undefined && before.baseUrl !== undefined && before.provider === provider
        ? ' To use an address of your own with this key, set "icode.baseUrl" again.'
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
