import {
  CoreErrorCode,
  type ListModelsParams,
  type ListModelsResult,
  type ModelProvider,
  RpcError,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import {
  type KnownModels,
  ModelChoice,
  type ModelSource,
  combinedNote,
  type ModelChoiceHost,
  isKnownModels,
  knownFrom,
  listModelsVia,
  modelLabel,
  modelsNote,
  nameProblem,
} from './modelPicker';
import type { Level, ModelsNote } from '../panelProtocol';

interface Settings {
  provider: ModelProvider;
  model?: string;
  baseUrl?: string;
}

/** The address of a company itself, which a saved key always names in full. */
const OWN = 'https://own.example';

const LISTED: ListModelsResult = {
  models: [{ id: 'model-b', name: 'Model B' }, { id: 'model-a' }],
};

/** An editor and a core that answer as told, and a record of what was done. */
function host(settings: Settings, answers: { key?: string; listed?: ListModelsResult | Error }) {
  const done: string[] = [];
  const shown: ModelsNote[] = [];
  const asked: { params: ListModelsParams; signal: AbortSignal }[] = [];
  /** Answers the list that was asked for last. Without a call, a list never answers. */
  let answer: () => void = () => undefined;
  const state = {
    settings,
    id: 'id-1',
    failKeep: false,
    hold: false,
    failKey: false,
    others: [] as ModelSource[],
    /** The level kept for each model, by its address and id. */
    levels: new Map<string, Level>(),
  };
  const made: ModelChoiceHost = {
    current: () =>
      state.failKey
        ? Promise.reject(new Error('the keyring said k-secret'))
        : Promise.resolve(
            answers.key === undefined || answers.key === ''
              ? undefined
              : {
                  id: state.id,
                  provider: state.settings.provider,
                  baseUrl: state.settings.baseUrl ?? OWN,
                  apiKey: answers.key,
                  ...(state.settings.model === undefined ? {} : { model: state.settings.model }),
                  label: 'A key',
                  inUse: true as const,
                },
          ),
    sources: async () => {
      const now = await made.current();
      return [...(now === undefined ? [] : [now]), ...state.others];
    },
    use: (id) => {
      done.push(`use ${id}`);
      state.id = id;
      return Promise.resolve();
    },
    list: (params, signal) => {
      asked.push({ params, signal });
      const listed = answers.listed ?? LISTED;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('listing the models was stopped'));
        });
        answer = () => {
          if (listed instanceof Error) {
            reject(listed);
          } else {
            resolve(listed);
          }
        };
        if (!state.hold) {
          answer();
        }
      });
    },
    keepModel: (_id, model) => {
      if (state.failKeep) {
        return Promise.reject(new Error('read-only settings'));
      }
      done.push(`keep ${model}`);
      state.settings = { ...state.settings, model };
      return Promise.resolve();
    },
    levelOf: (baseUrl, model) => state.levels.get(`${baseUrl} ${model}`),
    keepLevel: (baseUrl, model, level) => {
      done.push(`level ${model} ${level ?? 'default'}`);
      if (level === undefined) {
        state.levels.delete(`${baseUrl} ${model}`);
      } else {
        state.levels.set(`${baseUrl} ${model}`, level);
      }
    },
    show: (note) => shown.push(note),
    learned: (provider, baseUrl, known) =>
      done.push(`learned ${provider} ${baseUrl === OWN ? '-' : baseUrl} ${JSON.stringify(known)}`),
    warn: (message) => done.push(`warn ${message}`),
  };
  return {
    made,
    done,
    shown,
    asked,
    state,
    answer: () => {
      answer();
    },
  };
}

/** Lets what was started settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the list of models as the page shows it', () => {
  it('marks no model when none is chosen', () => {
    expect(modelsNote(LISTED, undefined)).toEqual({
      state: 'ready',
      items: [{ id: 'model-b', name: 'Model B' }, { id: 'model-a' }],
    });
  });

  it('marks the model of the settings as in use, and says when the provider has more', () => {
    expect(modelsNote({ ...LISTED, more: true }, 'model-a')).toEqual({
      state: 'ready',
      items: [
        { id: 'model-b', name: 'Model B' },
        { id: 'model-a', inUse: true },
      ],
      more: true,
    });
  });
});

describe('what a list teaches', () => {
  it('is the names of its models', () => {
    expect(knownFrom(LISTED)).toEqual({ names: { 'model-b': 'Model B' } });
    expect(knownFrom({ models: [] })).toEqual({ names: {} });
  });

  it('is taken back from what was kept only in its own shape', () => {
    expect(isKnownModels(knownFrom(LISTED))).toBe(true);
    expect(isKnownModels(undefined)).toBe(false);
    expect(isKnownModels({ names: ['a'] })).toBe(false);
    expect(isKnownModels({ names: { a: 5 } })).toBe(false);
    // An older iCode kept a model to use when none was chosen. Its names still count.
    expect(isKnownModels({ names: { a: 'A' }, default: 'a' })).toBe(true);
  });
});

describe('the model as the chat box names it', () => {
  const known: KnownModels = { names: { 'model-b': 'Model B' } };

  it('is the name its provider gives it, or its id when no name is known', () => {
    expect(modelLabel('model-b', known)).toBe('Model B');
    expect(modelLabel('model-a', known)).toBe('model-a');
    expect(modelLabel('model-b')).toBe('model-b');
  });

  it('is an invitation to choose when none is chosen, also where an older iCode kept a default', () => {
    const older: unknown = { ...known, default: 'model-b' };
    expect(modelLabel(undefined)).toBe('Choose a model');
    expect(modelLabel(undefined, older as KnownModels)).toBe('Choose a model');
  });

  it('takes no name from what every object has', () => {
    expect(modelLabel('constructor', { names: {} })).toBe('constructor');
    expect(modelLabel('toString', { names: {} })).toBe('toString');
  });
});

describe('a model name that is typed', () => {
  it('is one line of plain text of a bounded length', () => {
    expect(nameProblem(' my-model:latest ')).toBeUndefined();
    expect(nameProblem('x'.repeat(200))).toBeUndefined();
    expect(nameProblem('x'.repeat(201))).toContain('at most 200');
    expect(nameProblem(['two', 'lines'].join(String.fromCharCode(10)))).toContain('one line');
    expect(nameProblem(`a${String.fromCharCode(0x2028)}b`)).toContain('one line');
  });
});

describe('choosing the model', () => {
  it('shows that it asks, asks the provider in use with its key and address, and shows the list', async () => {
    const { made, done, shown, asked } = host(
      { provider: 'openai-compatible', baseUrl: 'https://models.example/v1', model: 'model-a' },
      { key: 'k-1' },
    );

    await new ModelChoice(made).open();

    expect(asked.map((one) => one.params)).toEqual([
      { provider: 'openai-compatible', apiKey: 'k-1', baseUrl: 'https://models.example/v1' },
    ]);
    expect(shown).toEqual([{ state: 'loading' }, modelsNote(LISTED, 'model-a')]);
    expect(done).toEqual([
      `learned openai-compatible https://models.example/v1 ${JSON.stringify(knownFrom(LISTED))}`,
    ]);
    expect(JSON.stringify(shown)).not.toContain('k-1');
  });

  it('shows the list it was answered with before at once, asks again behind it, and keeps it when that fails', async () => {
    const answers: { key: string; listed: ListModelsResult | Error } = {
      key: 'k-1',
      listed: LISTED,
    };
    const { made, shown } = host({ provider: 'anthropic' }, answers);
    const choice = new ModelChoice(made);
    await choice.open(true);
    choice.close();
    const newer: ListModelsResult = {
      models: [{ id: 'model-c', shelf: 'older', retires: '2027-01-14' }],
    };

    // The same list again is not shown a second time.
    await choice.open(true);
    choice.close();
    answers.listed = newer;
    await choice.open(true);
    choice.close();
    answers.listed = new Error('the provider could not be reached');
    await choice.open(true);

    expect(shown).toEqual([
      modelsNote(LISTED, undefined),
      modelsNote(LISTED, undefined),
      // The third time: what is remembered first, then what the provider says now.
      modelsNote(LISTED, undefined),
      modelsNote(newer, undefined),
      // Then the provider did not answer, and the list stays.
      modelsNote(newer, undefined),
    ]);
    expect(shown.at(-1)).toMatchObject({
      items: [{ id: 'model-c', shelf: 'older', retires: '2027-01-14' }],
    });
  });

  it('says why the provider did not list, and that no key is saved', async () => {
    const failed = host(
      { provider: 'anthropic' },
      { key: 'k', listed: new Error('this server does not list its models') },
    );
    await new ModelChoice(failed.made).open();
    expect(failed.shown.at(-1)).toEqual({
      state: 'failed',
      words: 'This server does not list its models.',
    });

    const keyless = host({ provider: 'anthropic' }, {});
    await new ModelChoice(keyless.made).open();
    expect(keyless.shown.at(-1)).toEqual({
      state: 'failed',
      words: 'No API key is in use.',
    });
    expect(keyless.asked).toEqual([]);
  });

  it('says nothing of asking when what shows the list already does', async () => {
    const { made, shown } = host({ provider: 'anthropic' }, { key: 'k' });

    await new ModelChoice(made).open(true);

    expect(shown).toEqual([modelsNote(LISTED, undefined)]);
  });

  it('says in its own words that the key could not be read', async () => {
    const { made, shown, state } = host({ provider: 'anthropic' }, { key: 'k' });
    state.failKey = true;

    await new ModelChoice(made).open();

    expect(shown.at(-1)).toEqual({
      state: 'failed',
      words: 'The saved API key could not be read.',
    });
  });

  it('keeps the model that is picked, trimmed, and only once', async () => {
    const { made, done } = host({ provider: 'anthropic' }, { key: 'k' });
    const choice = new ModelChoice(made);
    await choice.open();
    done.length = 0;

    await choice.pick(' model-a ');
    await choice.pick('model-b');

    expect(done).toEqual(['keep model-a']);
  });

  it('keeps a name that is typed while the provider is still asked, and stops the asking', async () => {
    const { made, done, shown, asked, state } = host({ provider: 'anthropic' }, { key: 'k' });
    state.hold = true;
    const choice = new ModelChoice(made);
    const opening = choice.open();
    await settle();

    await choice.pick('my-model');
    await opening;

    expect(asked[0]?.signal.aborted).toBe(true);
    expect(done).toEqual(['keep my-model']);
    expect(shown).toEqual([{ state: 'loading' }]);
  });

  it('stops the asking when the list is left, and shows nothing of it afterwards', async () => {
    const { made, done, shown, asked, state } = host({ provider: 'anthropic' }, { key: 'k' });
    state.hold = true;
    const choice = new ModelChoice(made);
    const opening = choice.open();
    await settle();

    choice.close();
    await opening;
    await choice.pick('model-a');

    expect(asked[0]?.signal.aborted).toBe(true);
    expect(shown).toEqual([{ state: 'loading' }]);
    expect(done).toEqual([]);
  });

  it('shows only the list that was opened last', async () => {
    const { made, shown, asked, state, answer } = host({ provider: 'anthropic' }, { key: 'k' });
    state.hold = true;
    const choice = new ModelChoice(made);
    const first = choice.open();
    await settle();
    const second = choice.open();
    await settle();
    answer();
    await Promise.all([first, second]);

    expect(asked.map((one) => one.signal.aborted)).toEqual([true, false]);
    expect(shown).toEqual([
      { state: 'loading' },
      { state: 'loading' },
      modelsNote(LISTED, undefined),
    ]);
  });

  it('keeps nothing that is not one line, when the provider or the address changed, or when it is the model in use', async () => {
    const lines = host({ provider: 'anthropic' }, { key: 'k' });
    const first = new ModelChoice(lines.made);
    await first.open();
    lines.done.length = 0;
    await first.pick(['two', 'lines'].join(String.fromCharCode(10)));
    expect(lines.done).toEqual(['warn A model name is one line of plain text.']);

    const moved = host(
      { provider: 'openai-compatible', baseUrl: 'https://one.example/v1' },
      { key: 'k' },
    );
    const second = new ModelChoice(moved.made);
    await second.open();
    moved.done.length = 0;
    moved.state.id = 'id-2';
    await second.pick('model-a');
    expect(moved.done).toHaveLength(1);
    expect(moved.done[0]).toContain('was not changed');

    const same = host({ provider: 'anthropic', model: 'model-a' }, { key: 'k' });
    const third = new ModelChoice(same.made);
    await third.open();
    same.done.length = 0;
    await third.pick('model-a');
    expect(same.done).toEqual([]);
  });

  it('keeps a level that is picked for the model of that address, and takes it back for the default', async () => {
    const { made, done, shown, state } = host(
      { provider: 'anthropic', model: 'model-b' },
      { key: 'k', listed: { models: [{ id: 'model-b', levels: ['low', 'high'] }] } },
    );
    const choice = new ModelChoice(made);
    await choice.open(true);
    done.length = 0;

    await choice.pick('model-b', { level: 'high' });
    expect(state.levels.get(`${OWN} model-b`)).toBe('high');
    await choice.open(true);
    expect(shown.at(-1)).toMatchObject({
      items: [{ id: 'model-b', inUse: true, levels: ['low', 'high'], level: 'high' }],
    });
    await choice.pick('model-b', { level: 'default' });

    expect(done.filter((line) => !line.startsWith('learned'))).toEqual([
      'level model-b high',
      'level model-b default',
    ]);
    expect(state.levels.size).toBe(0);
  });

  it('shows the list again with the picked model in use when the list is to stay, and takes the next pick', async () => {
    const { made, done, shown, state } = host(
      { provider: 'anthropic', model: 'model-b' },
      { key: 'k' },
    );
    const choice = new ModelChoice(made);
    await choice.open(true);

    // Both at once: each is taken after the one before.
    const first = choice.pick('model-a', { stay: true });
    const second = choice.pick('model-b', { stay: true });
    await Promise.all([first, second]);
    expect(shown.slice(-2)).toEqual([modelsNote(LISTED, 'model-a'), modelsNote(LISTED, 'model-b')]);

    const before = shown.length;
    await choice.pick('model-a', { level: 'high' });
    expect(done.slice(-2)).toEqual(['level model-a high', 'keep model-a']);
    expect(state.settings.model).toBe('model-a');
    // That pick closed the list.
    expect(shown).toHaveLength(before);
  });

  it('says so when the model could not be saved', async () => {
    const { made, done, state } = host({ provider: 'anthropic' }, { key: 'k' });
    state.failKeep = true;
    const choice = new ModelChoice(made);
    await choice.open();
    done.length = 0;

    await choice.pick('model-a');

    expect(done).toEqual(['warn The model could not be saved.']);
  });
});

describe('the models of several saved keys', () => {
  const OTHER: ModelSource = {
    id: 'id-2',
    provider: 'openai-compatible',
    baseUrl: 'https://models.example/v1',
    apiKey: 'k-2',
    model: 'model-a',
    label: 'Second',
  };

  it('are one list, under the name of each key, with only the model in use marked', async () => {
    const { made, shown, asked, state } = host(
      { provider: 'anthropic', model: 'model-b' },
      { key: 'k-1' },
    );
    state.others = [OTHER];

    await new ModelChoice(made).open(true);

    // Each key is asked in turn, with its own key and address.
    expect(asked.map((one) => one.params.apiKey)).toEqual(['k-1', 'k-2']);
    expect(shown.at(-1)).toEqual({
      state: 'ready',
      items: [
        { id: 'model-b', name: 'Model B', inUse: true, key: 'id-1' },
        { id: 'model-a', key: 'id-1' },
        // The model last chosen with a key that is not in use is not marked.
        { id: 'model-b', name: 'Model B', key: 'id-2' },
        { id: 'model-a', key: 'id-2' },
      ],
      groups: [
        { id: 'id-1', label: 'A key', inUse: true },
        { id: 'id-2', label: 'Second' },
      ],
    });
    expect(JSON.stringify(shown)).not.toContain('k-2');
    // Until the last key has answered, the list says that more is to come.
    expect(shown.map((note) => note.state === 'ready' && note.asking === true)).toEqual([
      true,
      false,
    ]);
  });

  it('stay in their order when a model of another key is picked and the list stays', async () => {
    const { made, shown, state } = host({ provider: 'anthropic' }, { key: 'k-1' });
    state.others = [OTHER];
    const choice = new ModelChoice(made);
    await choice.open(true);

    await choice.pick('model-b', { key: 'id-2', stay: true });

    expect(shown.at(-1)).toMatchObject({
      items: [
        { id: 'model-b', key: 'id-1' },
        { id: 'model-a', key: 'id-1' },
        { id: 'model-b', key: 'id-2', inUse: true },
        { id: 'model-a', key: 'id-2' },
      ],
      groups: [{ id: 'id-1' }, { id: 'id-2', inUse: true }],
    });
    expect(JSON.stringify(shown.at(-1)).match(/inUse/g)).toHaveLength(2);
  });

  it('say of a key that could not be listed why, beside the models of the others', () => {
    const first: ModelSource = { ...OTHER, id: 'id-1', label: 'First', inUse: true };
    const note = combinedNote(
      [first, OTHER],
      new Map([['id-1', LISTED]]),
      new Map([['id-2', 'The provider rejected the API key.']]),
    );

    expect(note).toMatchObject({
      state: 'ready',
      groups: [
        { id: 'id-1', label: 'First' },
        { id: 'id-2', label: 'Second', words: 'The provider rejected the API key.' },
      ],
    });
    expect(combinedNote([first, OTHER], new Map(), new Map())).toBeUndefined();
  });

  it('name the key of each model also when one key is listed and none is in use, so that a pick says whose it is', async () => {
    const { made, shown, done, state } = host({ provider: 'anthropic' }, {});
    state.others = [OTHER];
    const choice = new ModelChoice(made);

    await choice.open(true);
    expect(shown.at(-1)).toMatchObject({
      items: [
        { id: 'model-b', key: 'id-2' },
        { id: 'model-a', key: 'id-2' },
      ],
      groups: [{ id: 'id-2', label: 'Second' }],
    });
    // No model is marked as in use: no key is.
    expect(JSON.stringify(shown.at(-1))).not.toContain('inUse');

    // A name that is typed has no key to go to, and the person is told.
    await choice.pick('typed-name');
    expect(done.at(-1)).toBe('warn No key is in use. Pick a model of the list.');

    await choice.open(true);
    await choice.pick('model-a', { key: 'id-2' });
    expect(done.slice(-2)).toEqual(['keep model-a', 'use id-2']);
  });

  it('change nothing when the key in use cannot be read, and say what was kept when the key could not be used', async () => {
    const { made, done, state } = host({ provider: 'anthropic' }, { key: 'k-1' });
    state.others = [OTHER];
    const choice = new ModelChoice(made);

    await choice.open(true);
    state.failKey = true;
    await choice.pick('model-b', { key: 'id-2' });
    expect(done.filter((line) => !line.startsWith('learned'))).toEqual([
      'warn The saved API key could not be read, so the model was not changed.',
    ]);

    state.failKey = false;
    done.length = 0;
    made.use = () => Promise.reject(new Error('the key is no longer saved'));
    await choice.open(true);
    await choice.pick('model-b', { key: 'id-2' });
    expect(done.filter((line) => !line.startsWith('learned'))).toEqual([
      'keep model-b',
      'warn The model was kept with its key, but that key could not be made the one in use.',
    ]);
  });

  it('make the key of a picked model the one in use, with that model, and take no key that was not listed', async () => {
    const { made, done, state } = host({ provider: 'anthropic' }, { key: 'k-1' });
    state.others = [OTHER];
    const choice = new ModelChoice(made);

    await choice.open(true);
    await choice.pick('model-b', { key: 'id-2' });
    expect(done.filter((line) => !line.startsWith('learned'))).toEqual([
      'keep model-b',
      'use id-2',
    ]);

    done.length = 0;
    state.id = 'id-1';
    await choice.open(true);
    await choice.pick('model-b', { key: 'id-never-listed' });
    expect(done.filter((line) => !line.startsWith('learned'))).toEqual([]);
  });
});

describe('learning the names of the models', () => {
  it('asks once without showing anything, and keeps what it learned', async () => {
    const { made, done, shown } = host({ provider: 'anthropic' }, { key: 'k' });

    await new ModelChoice(made).learn();

    expect(shown).toEqual([]);
    expect(done).toEqual([`learned anthropic - ${JSON.stringify(knownFrom(LISTED))}`]);
  });

  it('asks nothing without a key, and a failure is told to nobody', async () => {
    const keyless = host({ provider: 'anthropic' }, {});
    await new ModelChoice(keyless.made).learn();
    expect(keyless.asked).toEqual([]);

    const failed = host({ provider: 'anthropic' }, { key: 'k', listed: new Error('no') });
    await new ModelChoice(failed.made).learn();
    expect(failed.done).toEqual([]);
    expect(failed.shown).toEqual([]);
  });

  it('gives way to a list the person opens, and does not begin while one is open', async () => {
    const { made, shown, asked, state, answer } = host({ provider: 'anthropic' }, { key: 'k' });
    state.hold = true;
    const choice = new ModelChoice(made);
    const learning = choice.learn();
    await settle();
    const opening = choice.open();
    await settle();
    await choice.learn();
    answer();
    await Promise.all([learning, opening]);

    expect(asked.map((one) => one.signal.aborted)).toEqual([true, false]);
    expect(shown.at(-1)).toEqual(modelsNote(LISTED, undefined));
  });
});

describe('asking the core for the models', () => {
  const PARAMS: ListModelsParams = { provider: 'anthropic', apiKey: 'k-secret' };

  function connection(answer: Promise<unknown>) {
    const sent: unknown[] = [];
    const notified: unknown[] = [];
    return {
      sent,
      notified,
      made: {
        send: (method: string, params?: object) => {
          sent.push({ method, params });
          return { id: 7, response: answer };
        },
        notify: (method: string, params?: object) => {
          notified.push({ method, params });
        },
      },
    };
  }

  it('sends the request and passes on the list', async () => {
    const { made, sent, notified } = connection(Promise.resolve(LISTED));

    const listed = await listModelsVia(made, PARAMS, new AbortController().signal);

    expect(listed).toEqual(LISTED);
    expect(sent).toEqual([{ method: 'model/list', params: PARAMS }]);
    expect(notified).toEqual([]);
  });

  it('tells the core to stop when the signal is aborted', async () => {
    let fail: (error: Error) => void = () => undefined;
    const { made, notified } = connection(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const stop = new AbortController();

    const listing = listModelsVia(made, PARAMS, stop.signal).catch((error: unknown) => error);
    stop.abort();
    fail(new RpcError(CoreErrorCode.ModelsNotListed, 'listing the models was stopped'));

    expect(notified).toEqual([{ method: '$/cancel', params: { id: 7 } }]);
    expect(((await listing) as Error).message).toBe('listing the models was stopped');
  });

  it('sends nothing for a list that was stopped before', async () => {
    const { made, sent, notified } = connection(Promise.resolve(LISTED));

    const failed: unknown = await listModelsVia(made, PARAMS, AbortSignal.abort()).catch(
      (caught: unknown) => caught,
    );

    expect((failed as Error).message).toBe('listing the models was stopped');
    expect(sent).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('tells the core nothing when the signal is aborted after the answer', async () => {
    const { made, notified } = connection(Promise.resolve(LISTED));
    const stop = new AbortController();

    await listModelsVia(made, PARAMS, stop.signal);
    stop.abort();

    expect(notified).toEqual([]);
  });

  it('passes on the words of the core about the provider, and of no other failure', async () => {
    const said = async (error: Error): Promise<string> => {
      const { made } = connection(Promise.reject(error));
      const failed: unknown = await listModelsVia(made, PARAMS, new AbortController().signal).catch(
        (caught: unknown) => caught,
      );
      return (failed as Error).message;
    };

    expect(
      await said(new RpcError(CoreErrorCode.ModelsNotListed, 'the provider rejected the API key')),
    ).toBe('the provider rejected the API key');
    expect(await said(new RpcError(-32603, 'internal with k-secret'))).toBe(
      'the models could not be listed',
    );
    expect(await said(new Error('the core exited with k-secret'))).toBe(
      'the models could not be listed',
    );
  });

  it('refuses an answer that is no list of models', async () => {
    const { made } = connection(Promise.resolve({ models: [{ id: '' }] }));

    const failed: unknown = await listModelsVia(made, PARAMS, new AbortController().signal).catch(
      (caught: unknown) => caught,
    );

    expect((failed as Error).message).toBe('the models could not be listed');
  });
});
