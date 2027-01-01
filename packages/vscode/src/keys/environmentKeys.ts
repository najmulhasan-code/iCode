import type { ModelProvider } from '@icode/protocol';
import {
  ANTHROPIC_ADDRESS,
  KNOWN_SERVERS,
  type KnownServer,
  OPENAI_ADDRESS,
  addressProblem,
  keyServer,
  keyWords,
  writtenAddress,
} from './keyRules';
import { keyOwner } from '../panelProtocol';

// Keys a person has already set on their computer, under the names the
// providers' own libraries read. iCode reads such a key where it is, each
// time it is needed, and keeps no copy: when the person changes the key,
// iCode follows. It is used only after the person said so in the panel.

/** A variable that holds a key, with whose key it is and where it goes. */
interface KeyVariable {
  readonly provider: ModelProvider;
  /** The address of the provider itself. */
  readonly address: string;
  /** The variable whose address the provider's own library takes in place of its own. */
  readonly base?: string;
}

function known(server: KnownServer): KeyVariable {
  return { provider: 'openai-compatible', address: KNOWN_SERVERS[server].address };
}

/** The variables iCode looks in, in the order they are listed. */
export const KEY_VARIABLES: Readonly<Record<string, KeyVariable>> = {
  ANTHROPIC_API_KEY: {
    provider: 'anthropic',
    address: ANTHROPIC_ADDRESS,
    base: 'ANTHROPIC_BASE_URL',
  },
  OPENAI_API_KEY: {
    provider: 'openai-compatible',
    address: OPENAI_ADDRESS,
    base: 'OPENAI_BASE_URL',
  },
  OPENROUTER_API_KEY: known('openrouter'),
  GROQ_API_KEY: known('groq'),
  TOGETHER_API_KEY: known('together'),
  FIREWORKS_API_KEY: known('fireworks'),
  CEREBRAS_API_KEY: known('cerebras'),
  DEEPSEEK_API_KEY: known('deepseek'),
  XAI_API_KEY: known('xai'),
  // Google's libraries take GOOGLE_API_KEY over GEMINI_API_KEY when both are set.
  GOOGLE_API_KEY: known('gemini'),
  GEMINI_API_KEY: known('gemini'),
};

/** What the environment says of one variable. */
export type EnvironmentKey =
  | {
      readonly provider: ModelProvider;
      readonly address: string;
      readonly key: string;
    }
  | { readonly problem: string };

/** The environment as the extension sees it. */
export type Environment = Readonly<Record<string, string | undefined>>;

/** The provider and address a key says itself it is for, when it does. */
function ownPlace(key: string): { provider: ModelProvider; address: string } | undefined {
  const owner = keyOwner(key);
  if (owner === 'anthropic') {
    return { provider: 'anthropic', address: ANTHROPIC_ADDRESS };
  }
  if (owner === 'openai') {
    return { provider: 'openai-compatible', address: OPENAI_ADDRESS };
  }
  const server = keyServer(key);
  return server === undefined
    ? undefined
    : { provider: 'openai-compatible', address: KNOWN_SERVERS[server].address };
}

/**
 * The key a variable holds and where it goes, what keeps it from being
 * used, or nothing when the variable holds no key. A problem never repeats
 * any part of the value.
 *
 * The address is the provider's own, or the one its library is told to use
 * instead, as that library would send it. A key that says itself whose it
 * is goes nowhere else than its company, unless an address was set for it
 * on purpose; it is never sent to a provider of the other kind.
 */
export function environmentKey(
  variable: string,
  environment: Environment,
): EnvironmentKey | undefined {
  const rule = KEY_VARIABLES[variable];
  if (rule === undefined || !Object.hasOwn(KEY_VARIABLES, variable)) {
    return undefined;
  }
  const key = environment[variable]?.trim() ?? '';
  if (key === '') {
    return undefined;
  }
  if (!keyWords(key).ok) {
    return { problem: `${variable} does not hold a key iCode can use.` };
  }
  let address = rule.address;
  const base = rule.base === undefined ? '' : (environment[rule.base]?.trim() ?? '');
  if (rule.base !== undefined && base !== '') {
    if (addressProblem(base) !== undefined) {
      return { problem: `${rule.base} is not an address a key may be sent to.` };
    }
    address = writtenAddress(base);
  }
  const own = ownPlace(key);
  if (
    own !== undefined &&
    (own.provider !== rule.provider || (base === '' && own.address !== address))
  ) {
    return { problem: `${variable} holds a key of another provider.` };
  }
  return { provider: rule.provider, address, key };
}
