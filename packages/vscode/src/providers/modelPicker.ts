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
import {
  type Level,
  MOST_MODELS,
  type ModelLine,
  type ModelsNote,
  type PickedModel,
} from '../panelProtocol';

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
 * people. Nothing of it decides where a key is sent.
 */
export interface KnownModels {
  readonly names: Readonly<Record<string, string>>;
}

/** What a list says that is worth keeping for the chat box. */
export function knownFrom(listed: ListModelsResult): KnownModels {
  const names: Record<string, string> = {};
  for (const model of listed.models) {
    if (model.name !== undefined) {
      names[model.id] = model.name;
    }
  }
  return { names };
}

/** Whether a value that was kept is what `knownFrom` makes. What was kept can be from an older iCode. */
export function isKnownModels(value: unknown): value is KnownModels {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { names } = value as Record<string, unknown>;
  return (
    typeof names === 'object' &&
    names !== null &&
    !Array.isArray(names) &&
    Object.values(names).every((name) => typeof name === 'string')
  );
}

/**
 * The model as the chat box names it: by the name its provider gives it
 * when that is known, else by its id. iCode picks none for the person.
 */
export function modelLabel(id: string | undefined, known?: KnownModels): string {
  if (id === undefined) {
    return 'Choose a model';
  }
  // Only a name of the list itself: a model can be named like a part of every object.
  return known !== undefined && Object.hasOwn(known.names, id) ? (known.names[id] ?? id) : id;
}

/** The words of a failure as a sentence of their own. */
function sentence(words: string): string {
  return `${words.slice(0, 1).toUpperCase()}${words.slice(1)}.`;
}

/** The level the person chose for a model of an address, when they chose one. */
export type LevelOf = (baseUrl: string, model: string) => Level | undefined;

/** The models of one list as the page shows them. */
function modelLines(
  listed: ListModelsResult,
  inUse: string | undefined,
  key?: string,
  levelOf?: (model: string) => Level | undefined,
): ModelLine[] {
  return listed.models.map((model) => {
    const level = levelOf?.(model.id);
    return {
      id: model.id,
      ...(model.name === undefined ? {} : { name: model.name }),
      ...(model.id === inUse ? { inUse: true as const } : {}),
      ...(model.shelf === undefined ? {} : { shelf: model.shelf }),
      ...(model.retires === undefined ? {} : { retires: model.retires }),
      ...(key === undefined ? {} : { key }),
      ...(model.levels === undefined ? {} : { levels: model.levels }),
      ...(level === undefined ? {} : { level }),
    };
  });
}

/**
 * The models of the saved keys that are shown, as one list: under each key
 * its own models, the key in use first. Only the model in use is marked so.
 * With the key in use alone the list is that key's, as `modelsNote` gives it.
 * Nothing when no key has answered or failed yet.
 */
export function combinedNote(
  sources: readonly ModelSource[],
  lists: ReadonlyMap<string, ListModelsResult>,
  failures: ReadonlyMap<string, string>,
  levelOf?: LevelOf,
): ModelsNote | undefined {
  const [only] = sources;
  if (sources.length === 1 && only?.inUse === true) {
    const listed = lists.get(only.id);
    const words = failures.get(only.id);
    return listed !== undefined
      ? modelsNote(listed, only.model, (model) => levelOf?.(only.baseUrl, model))
      : words === undefined
        ? undefined
        : { state: 'failed', words };
  }
  if (!sources.some((source) => lists.has(source.id) || failures.has(source.id))) {
    return undefined;
  }
  const items: ModelLine[] = [];
  let more = false;
  for (const source of sources) {
    const listed = lists.get(source.id);
    if (listed !== undefined) {
      const inUse = source.inUse === true ? source.model : undefined;
      // No more than the page takes: what is left out can be typed.
      const lines = modelLines(listed, inUse, source.id, (model) =>
        levelOf?.(source.baseUrl, model),
      ).slice(0, MOST_MODELS - items.length);
      items.push(...lines);
      more ||= listed.more === true || lines.length < listed.models.length;
    }
  }
  return {
    state: 'ready',
    items,
    groups: sources.map((source) => {
      const words = failures.get(source.id);
      return {
        id: source.id,
        label: source.label,
        ...(source.inUse === true ? { inUse: true as const } : {}),
        ...(words === undefined ? {} : { words }),
      };
    }),
    ...(more ? { more: true as const } : {}),
    ...(sources.some((source) => !lists.has(source.id) && !failures.has(source.id))
      ? { asking: true as const }
      : {}),
  };
}

/** The list as the page shows it. The model in use is marked. */
export function modelsNote(
  listed: ListModelsResult,
  inUse: string | undefined,
  levelOf?: (model: string) => Level | undefined,
): ModelsNote {
  return {
    state: 'ready',
    items: modelLines(listed, inUse, undefined, levelOf),
    ...(listed.more === true ? { more: true as const } : {}),
  };
}

/** The saved key in use, with the address it is for and the model chosen with it. */
export interface ModelSource {
  /** Names the saved key. It never changes. */
  readonly id: string;
  readonly provider: ModelProvider;
  /** The full address the key is sent to. */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model?: string;
  /** The name the person reads for the key. */
  readonly label: string;
  /** Set on the key in use in this window. */
  readonly inUse?: true;
}

/** What choosing a model needs of the editor and of the core. */
export interface ModelChoiceHost {
  /**
   * The saved key in use in this window, read as one with its address and
   * its model. Nothing when no key is in use.
   */
  current(): PromiseLike<ModelSource | undefined>;
  /**
   * Every saved key whose models belong in the list, the one in use first.
   */
  sources(): PromiseLike<readonly ModelSource[]>;
  /** Makes a saved key the one in use in this window. Rejects when it could not. */
  use(id: string): PromiseLike<void>;
  /**
   * Asks the provider for its models. It ends soon after the signal is
   * aborted, and rejects with an error whose words are for the person.
   */
  list(params: ListModelsParams, signal: AbortSignal): Promise<ListModelsResult>;
  /** Keeps the model with the saved key it was chosen for. */
  keepModel(id: string, model: string): PromiseLike<void>;
  /** The level the person chose for a model of an address. */
  levelOf: LevelOf;
  /** Keeps a level for a model of an address. With none, the model's own default holds. */
  keepLevel(baseUrl: string, model: string, level: Level | undefined): void;
  /** Shows the list, or that it is being asked for, or why it did not come. Nothing closes it. */
  show(note: ModelsNote): void;
  /** Keeps what a list taught, for the provider and the address it was asked of. */
  learned(provider: ModelProvider, baseUrl: string, known: KnownModels): void;
  warn(message: string): void;
}

/** A list that is open, and the saved key it was asked with once that is known. */
interface Asked {
  /** The saved keys of the list, in the order it was opened with. The one in use is marked. */
  sources?: readonly ModelSource[];
  /** Shows the list as it is now, when that is not what is shown. */
  show?: () => void;
  readonly stop: AbortController;
}

/** A saved key of an open list, once a model of one of them was picked. */
function marked(source: ModelSource, target: string, model: string): ModelSource {
  const { id, provider, baseUrl, apiKey, label } = source;
  const own = id === target ? model : source.model;
  return {
    id,
    provider,
    baseUrl,
    apiKey,
    label,
    ...(own === undefined ? {} : { model: own }),
    ...(id === target ? { inUse: true as const } : {}),
  };
}

/**
 * Lets the person choose the model from what their provider lists, or by a
 * name they type, and keeps the choice with the saved key in use.
 *
 * The list is asked for with the key and the address of one saved key.
 * When another key is in use by the time the person has chosen, nothing is
 * kept: the list was not of the provider now in use.
 */
export class ModelChoice {
  readonly #host: ModelChoiceHost;
  /** The list that is open, from the moment it is asked for until it is closed or picked from. */
  #open: Asked | undefined;
  /** A list that is asked for only to learn names, while it is. */
  #learning: AbortController | undefined;
  /**
   * The last list each saved key was answered with, while the editor is
   * open. A list that is opened again is shown from it at once, and asked
   * for again behind it.
   */
  readonly #lists = new Map<string, ListModelsResult>();
  /** Picks are taken one after another: a list that stays open can be picked from again at once. */
  #picks: Promise<void> = Promise.resolve();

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
    const stop = new AbortController();
    this.#learning = stop;
    try {
      const source = await this.#host.current();
      if (source === undefined || stop.signal.aborted) {
        return;
      }
      const listed = await this.#host.list(
        { provider: source.provider, apiKey: source.apiKey, baseUrl: source.baseUrl },
        stop.signal,
      );
      // A list the person opened meanwhile took its place.
      if (this.#learning !== stop) {
        return;
      }
      this.#lists.set(source.id, listed);
      this.#host.learned(source.provider, source.baseUrl, knownFrom(listed));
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
   * The list holds the models of every saved key that is shown, the key in
   * use first. Each key is asked in turn: the core answers one list at a
   * time. What a key was answered with before is shown at once.
   *
   * @param quiet Set when what shows the list already says that it is asked for.
   */
  async open(quiet = false): Promise<void> {
    this.close();
    // The core answers one list at a time.
    this.#learning?.abort();
    this.#learning = undefined;
    const asked: Asked = { stop: new AbortController() };
    this.#open = asked;
    if (!quiet) {
      this.#host.show({ state: 'loading' });
    }
    let sources: readonly ModelSource[];
    try {
      sources = await this.#host.sources();
    } catch {
      // Why it could not be read is the editor's to say, and not the list's.
      if (this.#open === asked) {
        this.#host.show({ state: 'failed', words: 'The saved API key could not be read.' });
      }
      return;
    }
    if (this.#open !== asked) {
      return;
    }
    if (sources.length === 0) {
      this.#host.show({ state: 'failed', words: 'No API key is in use.' });
      return;
    }
    asked.sources = sources;
    /** What each key is known to list, and why one did not. */
    const lists = new Map<string, ListModelsResult>();
    const failures = new Map<string, string>();
    for (const source of sources) {
      const before = this.#lists.get(source.id);
      if (before !== undefined) {
        lists.set(source.id, before);
      }
    }
    let last = '';
    const show = (): void => {
      const note = combinedNote(asked.sources ?? [], lists, failures, (baseUrl, model) =>
        this.#host.levelOf(baseUrl, model),
      );
      const written = JSON.stringify(note);
      // The same list again would only move what the person is looking at.
      if (note !== undefined && written !== last && this.#open === asked) {
        last = written;
        this.#host.show(note);
      }
    };
    asked.show = show;
    show();
    for (const source of sources) {
      try {
        const listed = await this.#host.list(
          { provider: source.provider, apiKey: source.apiKey, baseUrl: source.baseUrl },
          asked.stop.signal,
        );
        if (this.#open !== asked) {
          return;
        }
        this.#lists.set(source.id, listed);
        lists.set(source.id, listed);
        this.#host.learned(source.provider, source.baseUrl, knownFrom(listed));
      } catch (error) {
        if (this.#open !== asked) {
          return;
        }
        // A list that is shown stays as it is when it could not be asked for again.
        if (!lists.has(source.id)) {
          failures.set(
            source.id,
            sentence(error instanceof Error ? error.message : 'the models could not be listed'),
          );
        }
      }
      show();
    }
  }

  /** The person left the list. A list that is still being asked for is stopped. */
  close(): void {
    this.#open?.stop.abort();
    this.#open = undefined;
  }

  /**
   * The person picked a model of the list, or typed a name. It counts only
   * while a list is open, and closes it unless the list is to stay. A model
   * of another saved key than the one in use makes that key the one in use.
   */
  async pick(name: string, choice: PickedModel = {}): Promise<void> {
    const asked = this.#open;
    if (asked === undefined) {
      return;
    }
    if (choice.stay !== true) {
      this.close();
    }
    this.#picks = this.#picks.then(() => this.#take(asked, name.trim(), choice));
    await this.#picks;
  }

  async #take(asked: Asked, model: string, { key, level }: PickedModel): Promise<void> {
    const inUse = asked.sources?.find((source) => source.inUse === true)?.id;
    const target = key ?? inUse;
    if (model === '' || asked.sources === undefined) {
      return;
    }
    if (target === undefined) {
      this.#host.warn('No key is in use. Pick a model of the list.');
      return;
    }
    // Only a key whose models were in the list that was open.
    const source = asked.sources.find((one) => one.id === target);
    if (source === undefined) {
      return;
    }
    const problem = nameProblem(model);
    if (problem !== undefined) {
      this.#host.warn(problem);
      return;
    }
    let now: ModelSource | undefined;
    try {
      now = await this.#host.current();
    } catch {
      this.#host.warn('The saved API key could not be read, so the model was not changed.');
      return;
    }
    if (now?.id !== inUse) {
      this.#host.warn('Another key is in use by now, so the model was not changed.');
      return;
    }
    if (level !== undefined) {
      this.#host.keepLevel(source.baseUrl, model, level === 'default' ? undefined : level);
    }
    if (target === now?.id && model === now.model) {
      asked.show?.();
      return;
    }
    try {
      await this.#host.keepModel(target, model);
    } catch {
      this.#host.warn('The model could not be saved.');
      return;
    }
    if (target !== now?.id) {
      try {
        await this.#host.use(target);
      } catch {
        this.#host.warn(
          'The model was kept with its key, but that key could not be made the one in use.',
        );
        return;
      }
    }
    // A list that stays open marks the model now in use, and keeps its order.
    asked.sources = asked.sources.map((one) => marked(one, target, model));
    asked.show?.();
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
