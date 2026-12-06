import type { ModelProvider } from '@icode/protocol';
import {
  ANTHROPIC_ADDRESS,
  type ConnectionInfo,
  MAX_KEY,
  OPENAI_ADDRESS,
  addressProblem,
  hostOf,
  writtenAddress,
} from './connections';
import { keyOwner } from './panelProtocol';

// How a person gives iCode a key. The key is pasted into the password box
// of the editor, which no page can read. While it is typed, the box says
// where the key will be sent. A key that iCode recognises needs nothing
// more. For any other, the person says where it belongs.

/** What the password box says below what is typed. */
export interface KeyWords {
  readonly words: string;
  /** Whether what is typed can be taken as a key. */
  readonly ok: boolean;
}

/** Where a key that is not recognised belongs, as the person says. */
export type KeyPlace = 'openai' | 'openai-server' | 'anthropic-server';

/** What giving a key needs of the editor. */
export interface KeyEntryHost {
  /**
   * The password box of the editor. `says` is asked for every change of
   * what is typed. Gives the key, or nothing when the person left.
   */
  askKey(says: (typed: string) => KeyWords): PromiseLike<string | undefined>;
  /** Asked only for a key that is not recognised. */
  askPlace(): PromiseLike<KeyPlace | undefined>;
  /** The address of a server, typed in a box of the editor. */
  askAddress(problem: (typed: string) => string | undefined): PromiseLike<string | undefined>;
  /** Saves the key for the address as a record of its own. */
  add(provider: ModelProvider, address: string, key: string): Promise<ConnectionInfo>;
  warn(message: string): void;
}

/** What is said of what is typed into the password box. Never a part of it. */
export function keyWords(typed: string): KeyWords {
  const key = typed.trim();
  if (key === '') {
    return { words: '', ok: false };
  }
  if (key.length > MAX_KEY) {
    return { words: 'This is longer than an API key.', ok: false };
  }
  // A line of a settings file, or a key in quotes, is not a key: what
  // stands around the key would be sent with it, and would hide whose it
  // is. An equals sign is part of a key only at its end.
  // Nor is anything that cannot be seen: every key is plain characters.
  if (!/^[!-~]+$/.test(key) || /["'`]/.test(key) || /=(?!=*$)/.test(key) || /.sk-ant-/.test(key)) {
    return { words: 'Paste the key alone, without a name, quotes or spaces.', ok: false };
  }
  if (key.startsWith('sk-admin-')) {
    return {
      words: 'This is a key for managing an OpenAI account, which no model answers to.',
      ok: false,
    };
  }
  const owner = keyOwner(key);
  if (owner === 'anthropic') {
    return {
      words: `A key of Anthropic. It will be sent only to ${hostOf(ANTHROPIC_ADDRESS)}.`,
      ok: true,
    };
  }
  if (owner === 'openai') {
    return {
      words: `A key of OpenAI. It will be sent only to ${hostOf(OPENAI_ADDRESS)}.`,
      ok: true,
    };
  }
  return {
    words: 'iCode does not recognise this key. Press Enter to say where it belongs.',
    ok: true,
  };
}

/**
 * Takes a key from the person and saves it for the place it belongs to.
 *
 * A key that is recognised goes to the company it is of, at that company's
 * own address. A key that is not recognised goes nowhere until the person
 * has said where it belongs: to OpenAI, or to a server whose address they
 * give. Nothing that was saved before is changed.
 *
 * @returns The saved key, or nothing when none was saved.
 */
export async function enterKey(host: KeyEntryHost): Promise<ConnectionInfo | undefined> {
  const key = (await host.askKey(keyWords))?.trim() ?? '';
  // The box does not let through what is not a key. This holds also if it did.
  if (!keyWords(key).ok) {
    return undefined;
  }
  const owner = keyOwner(key);
  let provider: ModelProvider;
  let address: string;
  if (owner === 'anthropic') {
    provider = 'anthropic';
    address = ANTHROPIC_ADDRESS;
  } else if (owner === 'openai') {
    provider = 'openai-compatible';
    address = OPENAI_ADDRESS;
  } else {
    const place = await host.askPlace();
    if (place === undefined) {
      return undefined;
    }
    provider = place === 'anthropic-server' ? 'anthropic' : 'openai-compatible';
    if (place === 'openai') {
      address = OPENAI_ADDRESS;
    } else {
      const typed = await host.askAddress(addressProblem);
      if (typed === undefined || addressProblem(typed) !== undefined) {
        return undefined;
      }
      address = writtenAddress(typed);
    }
  }
  try {
    return await host.add(provider, address, key);
  } catch {
    host.warn(
      `The API key for ${hostOf(address)} could not be saved in the secret storage of the editor.`,
    );
    return undefined;
  }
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
