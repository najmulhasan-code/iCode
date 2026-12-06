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
import type { ModelSettings } from './settings';

/** One line of the list a person picks a model from. */
export type ModelItem =
  | {
      readonly kind: 'model';
      readonly id: string;
      readonly label: string;
      readonly description: string;
      /** Set on the model iCode uses now. */
      readonly inUse?: true;
    }
  | { readonly kind: 'type'; readonly label: string; readonly description: string };

/** What the list shows once the provider has answered. */
export interface ModelItems {
  readonly items: readonly ModelItem[];
  readonly placeHolder: string;
}

/** What choosing a model needs of the editor and of the core. */
export interface ModelPickFlow {
  /** The provider in use, and the address and the model of the person's own settings. */
  settings(): ModelSettings;
  readKey(provider: ModelProvider): PromiseLike<string | undefined>;
  /**
   * Asks the provider for its models. It ends soon after the signal is
   * aborted, and rejects with an error whose words are for the person.
   */
  list(params: ListModelsParams, signal: AbortSignal): Promise<ListModelsResult>;
  /**
   * Shows a list at once, which fills when `loaded` is there. Resolves
   * with the line the person picked, or with nothing when they left.
   */
  pick(options: {
    readonly title: string;
    readonly placeHolder: string;
    /** The lines shown while the provider is asked. */
    readonly first: readonly ModelItem[];
    readonly loaded: Promise<ModelItems>;
  }): Promise<ModelItem | undefined>;
  /** Asks for the name of a model in a box. */
  askName(options: {
    readonly title: string;
    readonly prompt: string;
    readonly value: string;
    /** Says what is wrong with a name, or nothing when it can be kept. */
    readonly validate: (value: string) => string | undefined;
  }): PromiseLike<string | undefined>;
  /** Keeps the model in the person's own settings. */
  keepModel(model: string): PromiseLike<void>;
  /** Has the person asked for their key: without one no provider answers. */
  askKey(): void;
  warn(message: string): void;
}

const TYPE: ModelItem = {
  kind: 'type',
  label: 'Type a model name',
  description: 'for a model that is not listed',
};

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
 * The model as the chat box names it. Anthropic has a model that is used
 * when none is chosen. Another provider needs one to be chosen.
 */
export function modelLabel(provider: ModelProvider, model: string | undefined): string {
  return model ?? (provider === 'anthropic' ? 'Default model' : 'Choose a model');
}

/**
 * Text of a provider as a list of the editor shows it. The editor draws
 * `$(name)` as an icon, so the two characters that begin one are parted.
 */
function plain(text: string): string {
  return text.replaceAll('$(', '$ (');
}

/** The words of a failure as a sentence of their own. */
function sentence(words: string): string {
  return `${words.slice(0, 1).toUpperCase()}${words.slice(1)}.`;
}

/** The lines for what a provider listed. The model in use and the one used when none is set are marked. */
export function modelItems(listed: ListModelsResult, current: string | undefined): ModelItems {
  const inUse = current ?? listed.default;
  const items: ModelItem[] = listed.models.map((model) => {
    const marks = [
      ...(model.name === undefined ? [] : [plain(model.id)]),
      ...(model.id === inUse ? ['in use'] : []),
      ...(model.id === listed.default ? ['default'] : []),
    ];
    return {
      kind: 'model',
      id: model.id,
      label: plain(model.name ?? model.id),
      description: marks.join(', '),
      ...(model.id === inUse ? { inUse: true as const } : {}),
    };
  });
  return {
    items: [...items, TYPE],
    placeHolder:
      listed.models.length === 0
        ? 'The provider listed no models. You can type a model name.'
        : listed.more === true
          ? 'Choose a model. The provider has more than are listed: you can type a name.'
          : 'Choose a model',
  };
}

/**
 * Lets the person choose the model from what their provider lists, or type
 * its name, and keeps the choice in their settings. A server that lists
 * nothing still leaves the name to be typed.
 *
 * The list is asked for with the key and the address the settings name at
 * that moment. When either setting is another one by the time the person
 * has chosen, nothing is kept: the list was not of the provider now in use.
 *
 * Leaving the list or the box changes nothing.
 */
export async function chooseModel(flow: ModelPickFlow): Promise<void> {
  const settings = flow.settings();
  const apiKey = await flow.readKey(settings.provider);
  if (apiKey === undefined || apiKey === '') {
    flow.askKey();
    return;
  }
  const stop = new AbortController();
  const loaded = flow
    .list(
      {
        provider: settings.provider,
        apiKey,
        ...(settings.baseUrl === undefined ? {} : { baseUrl: settings.baseUrl }),
      },
      stop.signal,
    )
    .then(
      (listed) => modelItems(listed, settings.model),
      (error: unknown): ModelItems => ({
        items: [TYPE],
        placeHolder: `${sentence(error instanceof Error ? error.message : 'the models could not be listed')} You can type a model name.`,
      }),
    );
  let picked: ModelItem | undefined;
  try {
    picked = await flow.pick({
      title: 'iCode: choose the model',
      placeHolder: 'Asking the provider for its models',
      first: [TYPE],
      loaded,
    });
  } finally {
    // A list that is still being asked for is of no use any more.
    stop.abort();
  }
  if (picked === undefined) {
    return;
  }
  let model: string;
  if (picked.kind === 'model') {
    model = picked.id;
  } else {
    const typed = await flow.askName({
      title: 'iCode: model name',
      prompt: 'The name of the model as the provider spells it.',
      value: settings.model ?? '',
      validate: nameProblem,
    });
    model = typed?.trim() ?? '';
    if (model === '' || nameProblem(model) !== undefined) {
      return;
    }
  }
  const now = flow.settings();
  if (now.provider !== settings.provider || now.baseUrl !== settings.baseUrl) {
    flow.warn(
      'The provider or the address in your settings changed meanwhile, so the model was not changed.',
    );
    return;
  }
  if (model === now.model) {
    return;
  }
  try {
    await flow.keepModel(model);
  } catch {
    flow.warn('The model could not be saved to your settings.');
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
