import {
  CANCEL_METHOD,
  CoreErrorCode,
  LIST_MODELS_METHOD,
  type ListModelsParams,
  type ListModelsResult,
  type ModelProvider,
  RpcError,
  type SentRequest,
  isListModelsResult,
} from '@icode/protocol';
import type { ModelsNote } from './panelProtocol';
import type { ModelSettings } from './settings';

/** The longest name of a model that is kept. */
const MAX_NAME = 200;

/** What is wrong with a model name a person typed, or nothing. */
export function nameProblem(value: string): string | undefined {
  const name = value.trim();
  if (name.length > MAX_NAME) {
    return `A model name has at most ${String(MAX_NAME)} characters.`;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) {
    return 'A model name is one line of plain text.';
  }
  return undefined;
}

/**
 * What iCode has learned from a provider's list: the name of each model for
 * people, and the model that is used when none is chosen. Nothing of it
 * decides where a key is sent.
 */
export interface KnownModels {
  readonly names: Readonly<Record<string, string>>;
  readonly default?: string;
}

/** What a list says that is worth keeping for the chat box. */
export function knownFrom(listed: ListModelsResult): KnownModels {
  const names: Record<string, string> = {};
  for (const model of listed.models) {
    if (model.name !== undefined) {
      names[model.id] = model.name;
    }
  }
  return { names, ...(listed.default === undefined ? {} : { default: listed.default }) };
}

/** Whether a value that was kept is what `knownFrom` makes. What was kept can be from an older iCode. */
export function isKnownModels(value: unknown): value is KnownModels {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { names, default: standard } = value as Record<string, unknown>;
  return (
    typeof names === 'object' &&
    names !== null &&
    !Array.isArray(names) &&
    Object.values(names).every((name) => typeof name === 'string') &&
    (standard === undefined || typeof standard === 'string')
  );
}

/**
 * The model as the chat box names it: by the name its provider gives it
 * when that is known, else by its id. Anthropic has a model that is used
 * when none is chosen. Another provider needs one to be chosen.
 */
export function modelLabel(
  provider: ModelProvider,
  model: string | undefined,
  known?: KnownModels,
): string {
  const id = model ?? (provider === 'anthropic' ? known?.default : undefined);
  if (id === undefined) {
    return provider === 'anthropic' ? 'Default model' : 'Choose a model';
  }
  // Only a name of the list itself: a model can be named like a part of every object.
  return known !== undefined && Object.hasOwn(known.names, id) ? (known.names[id] ?? id) : id;
}

/** The words of a failure as a sentence of their own. */
function sentence(words: string): string {
  return `${words.slice(0, 1).toUpperCase()}${words.slice(1)}.`;
}

/** The list as the page shows it. The model in use and the one used when none is set are marked. */
export function modelsNote(listed: ListModelsResult, current: string | undefined): ModelsNote {
  const inUse = current ?? listed.default;
  return {
    state: 'ready',
    items: listed.models.map((model) => ({
      id: model.id,
      ...(model.name === undefined ? {} : { name: model.name }),
      ...(model.id === inUse ? { inUse: true as const } : {}),
      ...(model.id === listed.default ? { standard: true as const } : {}),
    })),
    ...(listed.more === true ? { more: true as const } : {}),
  };
}

/** What choosing a model needs of the editor and of the core. */
export interface ModelChoiceHost {
  /** The provider in use, and the address and the model of the person's own settings. */
  settings(): ModelSettings;
  readKey(provider: ModelProvider): PromiseLike<string | undefined>;
  /**
   * Asks the provider for its models. It ends soon after the signal is
   * aborted, and rejects with an error whose words are for the person.
   */
  list(params: ListModelsParams, signal: AbortSignal): Promise<ListModelsResult>;
  /** Keeps the model in the person's own settings. */
  keepModel(model: string): PromiseLike<void>;
  /** Shows the list, or that it is being asked for, or why it did not come. Nothing closes it. */
  show(note: ModelsNote): void;
  /** Keeps what a list taught, for the provider and the address it was asked of. */
  learned(provider: ModelProvider, baseUrl: string | undefined, known: KnownModels): void;
  warn(message: string): void;
}

/** The provider and the address a list was asked of. */
interface Asked {
  readonly provider: ModelProvider;
  readonly baseUrl: string | undefined;
  readonly stop: AbortController;
}

/**
 * Lets the person choose the model from what their provider lists, or by a
 * name they type, and keeps the choice in their settings.
 *
 * The list is asked for with the key and the address the settings name at
 * that moment. When either setting is another one by the time the person
 * has chosen, nothing is kept: the list was not of the provider now in use.
 */
export class ModelChoice {
  readonly #host: ModelChoiceHost;
  /** The list that is open, from the moment it is asked for until it is closed or picked from. */
  #open: Asked | undefined;
  /** A list that is asked for only to learn names, while it is. */
  #learning: AbortController | undefined;

  constructor(host: ModelChoiceHost) {
    this.#host = host;
  }

  /**
   * Asks for the list without showing it, to learn the names of the models
   * for the chat box. It gives way to a list the person opens, and a
   * failure of it is nobody's concern.
   */
  async learn(): Promise<void> {
    if (this.#open !== undefined || this.#learning !== undefined) {
      return;
    }
    const settings = this.#host.settings();
    const stop = new AbortController();
    this.#learning = stop;
    try {
      const apiKey = await this.#host.readKey(settings.provider);
      if (apiKey === undefined || apiKey === '' || stop.signal.aborted) {
        return;
      }
      const listed = await this.#host.list(
        {
          provider: settings.provider,
          apiKey,
          ...(settings.baseUrl === undefined ? {} : { baseUrl: settings.baseUrl }),
        },
        stop.signal,
      );
      this.#host.learned(settings.provider, settings.baseUrl, knownFrom(listed));
    } catch {
      // The chat box then names the model by its id.
    } finally {
      if (this.#learning === stop) {
        this.#learning = undefined;
      }
    }
  }

  /**
   * The person opened the list. One that was open before is closed.
   *
   * @param quiet Set when what shows the list already says that it is asked for.
   */
  async open(quiet = false): Promise<void> {
    this.close();
    // The core answers one list at a time.
    this.#learning?.abort();
    this.#learning = undefined;
    const settings = this.#host.settings();
    const asked: Asked = {
      provider: settings.provider,
      baseUrl: settings.baseUrl,
      stop: new AbortController(),
    };
    this.#open = asked;
    if (!quiet) {
      this.#host.show({ state: 'loading' });
    }
    let note: ModelsNote;
    try {
      let apiKey: string | undefined;
      try {
        apiKey = await this.#host.readKey(settings.provider);
      } catch (error) {
        // Why it could not be read is the editor's to say, and not the list's.
        throw new Error('the saved API key could not be read', { cause: error });
      }
      if (apiKey === undefined || apiKey === '') {
        throw new Error('no API key is saved for this provider');
      }
      if (this.#open !== asked) {
        return;
      }
      const listed = await this.#host.list(
        {
          provider: settings.provider,
          apiKey,
          ...(settings.baseUrl === undefined ? {} : { baseUrl: settings.baseUrl }),
        },
        asked.stop.signal,
      );
      this.#host.learned(asked.provider, asked.baseUrl, knownFrom(listed));
      note = modelsNote(listed, settings.model);
    } catch (error) {
      note = {
        state: 'failed',
        words: sentence(error instanceof Error ? error.message : 'the models could not be listed'),
      };
    }
    // A list that was closed meanwhile, or opened again, is not shown.
    if (this.#open === asked) {
      this.#host.show(note);
    }
  }

  /** The person left the list. A list that is still being asked for is stopped. */
  close(): void {
    this.#open?.stop.abort();
    this.#open = undefined;
  }

  /**
   * The person picked a model of the list, or typed a name. It counts only
   * while a list is open, and closes it.
   */
  async pick(name: string): Promise<void> {
    const asked = this.#open;
    if (asked === undefined) {
      return;
    }
    this.close();
    const model = name.trim();
    if (model === '') {
      return;
    }
    const problem = nameProblem(model);
    if (problem !== undefined) {
      this.#host.warn(problem);
      return;
    }
    const now = this.#host.settings();
    if (now.provider !== asked.provider || now.baseUrl !== asked.baseUrl) {
      this.#host.warn(
        'The provider or the address in your settings changed meanwhile, so the model was not changed.',
      );
      return;
    }
    if (model === now.model) {
      return;
    }
    try {
      await this.#host.keepModel(model);
    } catch {
      this.#host.warn('The model could not be saved to your settings.');
    }
  }
}

/** The part of a connection to the core that a list needs. */
export interface ListConnection {
  send(method: string, params?: object): SentRequest;
  notify(method: string, params?: object): void;
}

/**
 * Asks the core for the models of a provider. The core is told to stop when
 * the signal is aborted. A failure has words for the person, and never the
 * parameters, which hold the key.
 */
export async function listModelsVia(
  connection: ListConnection,
  params: ListModelsParams,
  signal: AbortSignal,
): Promise<ListModelsResult> {
  // Nothing is sent, the key least of all, for a list nobody waits for.
  if (signal.aborted) {
    throw new Error('listing the models was stopped');
  }
  const sent = connection.send(LIST_MODELS_METHOD, params);
  const cancel = (): void => {
    connection.notify(CANCEL_METHOD, { id: sent.id });
  };
  signal.addEventListener('abort', cancel, { once: true });
  let answer: unknown;
  try {
    answer = await sent.response;
  } catch (error) {
    // Only what the core says of the provider is passed on, in its own fixed words.
    throw new Error(
      error instanceof RpcError && error.code === CoreErrorCode.ModelsNotListed
        ? error.message
        : 'the models could not be listed',
      { cause: error },
    );
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  if (!isListModelsResult(answer)) {
    throw new Error('the models could not be listed');
  }
  return answer;
}
