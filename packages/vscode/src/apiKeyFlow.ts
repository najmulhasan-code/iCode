import { MODEL_PROVIDERS, type ModelProvider } from '@icode/protocol';

/** The providers as a person reads them. */
export const PROVIDER_NAMES: Readonly<Record<ModelProvider, string>> = {
  anthropic: 'Anthropic',
  'openai-compatible': 'OpenAI or a compatible server',
};

/** What asking the person for a key needs of the editor. */
export interface KeyFlow {
  /** The provider in use, and the address and the model of the person's own settings. */
  settings(): { provider: ModelProvider; model?: string; baseUrl?: string };
  pick(
    items: readonly { label: string; description: string; provider: ModelProvider }[],
    options: { title: string; placeHolder: string },
  ): PromiseLike<{ provider: ModelProvider } | undefined>;
  /** Asks for the key in a box that hides it. */
  askKey(options: { title: string; prompt: string }): PromiseLike<string | undefined>;
  store(provider: ModelProvider, key: string): PromiseLike<void>;
  /**
   * Makes another provider the one in use, and takes the address and the
   * model out of the settings: they were for the provider before.
   */
  useProvider(provider: ModelProvider): PromiseLike<void>;
  tell(message: string): void;
  warn(message: string): void;
}

/** The host of an address, or the address when it is not one. Never more of it: a path could hold a name. */
function hostOf(address: string): string {
  let host = '';
  try {
    ({ host } = new URL(address));
  } catch {
    // Not an address: said below.
  }
  return host === '' ? 'the address in your settings' : host;
}

/**
 * Asks the person whose key it is, then for the key, and saves it.
 *
 * A key is sent to the address the settings name. Those settings are one
 * pair for both providers, so when the person picks another provider than
 * the one in use, the address and the model are cleared before the key is
 * saved: a key for one provider is never sent to an address that was set
 * for the other. With the provider unchanged, the box names the host the
 * key will be sent to.
 *
 * Leaving either box changes nothing.
 */
export async function askForApiKey(flow: KeyFlow): Promise<void> {
  const { provider: current, baseUrl, model } = flow.settings();
  const picked = await flow.pick(
    MODEL_PROVIDERS.map((provider) => ({
      label: PROVIDER_NAMES[provider],
      description: provider === current ? 'in use' : '',
      provider,
    })),
    {
      title: 'iCode: which provider is the API key for?',
      placeHolder: 'iCode will use the provider you choose',
    },
  );
  if (picked === undefined) {
    return;
  }
  const { provider } = picked;
  const changed = provider !== current;
  const target = !changed && baseUrl !== undefined ? hostOf(baseUrl) : PROVIDER_NAMES[provider];
  const typed = await flow.askKey({
    title: `iCode: API key for ${PROVIDER_NAMES[provider]}`,
    prompt: `The key is kept in the secret storage of VS Code and is sent only to ${target}.`,
  });
  const key = typed?.trim() ?? '';
  if (key === '') {
    return;
  }
  if (changed) {
    try {
      await flow.useProvider(provider);
    } catch {
      flow.warn(
        'The provider could not be changed in your settings, so the key was not saved. Look at the settings "icode.provider", "icode.baseUrl" and "icode.model": some may have been cleared.',
      );
      return;
    }
  }
  try {
    await flow.store(provider, key);
  } catch {
    flow.warn(
      `The API key for ${PROVIDER_NAMES[provider]} could not be saved in the secret storage of VS Code.`,
    );
    return;
  }
  const saved = `The API key for ${PROVIDER_NAMES[provider]} is saved.`;
  // What was set for the provider before is gone, and the person is told.
  const cleared =
    changed && (baseUrl !== undefined || model !== undefined)
      ? ` The address and the model in your settings were for ${PROVIDER_NAMES[current]} and were cleared.`
      : '';
  const needed =
    provider === 'openai-compatible' && (changed || model === undefined)
      ? ' Set the model name in the setting "icode.model", and the address in "icode.baseUrl" for a server other than OpenAI.'
      : '';
  flow.tell(`${saved}${cleared}${needed}`);
}

/**
 * One run at a time among everything that is wrapped by the same gate: a
 * request while another of them runs is dropped.
 */
export function sharedGate(): (run: () => Promise<void>) => () => Promise<void> {
  let open = false;
  return (run) => async () => {
    if (open) {
      return;
    }
    open = true;
    try {
      await run();
    } finally {
      open = false;
    }
  };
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
