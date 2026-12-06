import {
  CoreErrorCode,
  type ListModelsParams,
  type ListModelsResult,
  type ModelProvider,
  RpcError,
} from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import {
  chooseModel,
  listModelsVia,
  type ModelItem,
  type ModelItems,
  type ModelPickFlow,
  modelItems,
} from './modelPicker';

interface Settings {
  provider: ModelProvider;
  model?: string;
  baseUrl?: string;
}

/** A person and an editor that answer as told, and a record of what was done. */
function flow(
  settings: Settings,
  answers: {
    key?: string;
    listed?: ListModelsResult | Error;
    /** Picks a line of the list once it has filled. Without it the person leaves. */
    pick?: (shown: ModelItems) => ModelItem | undefined;
    name?: string;
    /** What the settings say once the person has chosen. */
    later?: Settings;
    failKeep?: boolean;
  },
) {
  const done: string[] = [];
  const seen: { params?: ListModelsParams; signal?: AbortSignal; shown?: ModelItems } = {};
  let current = settings;
  const made: ModelPickFlow = {
    settings: () => current,
    readKey: () => Promise.resolve(answers.key),
    list: (params, signal) => {
      seen.params = params;
      seen.signal = signal;
      const listed = answers.listed ?? { models: [] };
      return listed instanceof Error ? Promise.reject(listed) : Promise.resolve(listed);
    },
    pick: async ({ loaded }) => {
      seen.shown = await loaded;
      current = answers.later ?? current;
      return answers.pick?.(seen.shown);
    },
    askName: () => Promise.resolve(answers.name),
    keepModel: (model) => {
      if (answers.failKeep === true) {
        return Promise.reject(new Error('read-only settings'));
      }
      done.push(`keep ${model}`);
      return Promise.resolve();
    },
    askKey: () => done.push('ask for the key'),
    warn: (message) => done.push(`warn ${message}`),
  };
  return { made, done, seen };
}

const LISTED: ListModelsResult = {
  models: [{ id: 'model-b', name: 'Model B' }, { id: 'model-a' }],
  default: 'model-b',
};
const line = (id: string) => (shown: ModelItems) =>
  shown.items.find((item) => item.kind === 'model' && item.id === id);
const typeLine = (shown: ModelItems) => shown.items.find((item) => item.kind === 'type');

describe('the lines of the list of models', () => {
  it('name each model, mark the default as in use when none is set, and end with typing a name', () => {
    expect(modelItems(LISTED, undefined)).toEqual({
      items: [
        { kind: 'model', id: 'model-b', label: 'Model B', description: 'model-b, in use, default' },
        { kind: 'model', id: 'model-a', label: 'model-a', description: '' },
        { kind: 'type', label: 'Type a model name', description: 'for a model that is not listed' },
      ],
      placeHolder: 'Choose a model',
    });
  });

  it('mark the model of the settings as in use', () => {
    const { items } = modelItems(LISTED, 'model-a');

    expect(items.map((item) => item.description).slice(0, 2)).toEqual([
      'model-b, default',
      'in use',
    ]);
  });

  it('say when the provider has more models, or none', () => {
    expect(modelItems({ ...LISTED, more: true }, undefined).placeHolder).toContain('more than');
    expect(modelItems({ models: [] }, undefined).placeHolder).toContain('listed no models');
  });
});

describe('choosing the model', () => {
  it('asks the provider in use with its key and address, and keeps the model that is picked', async () => {
    const { made, done, seen } = flow(
      { provider: 'openai-compatible', baseUrl: 'https://models.example/v1' },
      { key: 'k-1', listed: LISTED, pick: line('model-a') },
    );

    await chooseModel(made);

    expect(seen.params).toEqual({
      provider: 'openai-compatible',
      apiKey: 'k-1',
      baseUrl: 'https://models.example/v1',
    });
    expect(done).toEqual(['keep model-a']);
  });

  it('asks for the key first when none is saved, and asks no provider', async () => {
    const { made, done, seen } = flow({ provider: 'anthropic' }, {});

    await chooseModel(made);

    expect(done).toEqual(['ask for the key']);
    expect(seen.params).toBeUndefined();
  });

  it('changes nothing when the person leaves the list, and stops a list that is asked for', async () => {
    const { made, done, seen } = flow({ provider: 'anthropic' }, { key: 'k', listed: LISTED });

    await chooseModel(made);

    expect(done).toEqual([]);
    expect(seen.signal?.aborted).toBe(true);
  });

  it('keeps a name that is typed, trimmed', async () => {
    const { made, done } = flow(
      { provider: 'anthropic' },
      { key: 'k', listed: LISTED, pick: typeLine, name: ' my-model ' },
    );

    await chooseModel(made);

    expect(done).toEqual(['keep my-model']);
  });

  it('changes nothing when no name is typed', async () => {
    const { made, done } = flow(
      { provider: 'anthropic' },
      { key: 'k', listed: LISTED, pick: typeLine, name: '  ' },
    );

    await chooseModel(made);

    expect(done).toEqual([]);
  });

  it('says why the provider did not list, and still lets a name be typed', async () => {
    const { made, done, seen } = flow(
      { provider: 'openai-compatible' },
      {
        key: 'k',
        listed: new Error('this server does not list its models'),
        pick: typeLine,
        name: 'local-model',
      },
    );

    await chooseModel(made);

    expect(seen.shown).toEqual({
      items: [
        { kind: 'type', label: 'Type a model name', description: 'for a model that is not listed' },
      ],
      placeHolder: 'This server does not list its models. You can type a model name.',
    });
    expect(done).toEqual(['keep local-model']);
  });

  it('keeps nothing when the provider or the address changed while the list was open', async () => {
    const { made, done } = flow(
      { provider: 'anthropic' },
      { key: 'k', listed: LISTED, pick: line('model-a'), later: { provider: 'openai-compatible' } },
    );

    await chooseModel(made);

    expect(done).toEqual([
      'warn The provider or the address in your settings changed meanwhile, so the model was not changed.',
    ]);
  });

  it('writes nothing when the model picked is the one in the settings', async () => {
    const { made, done } = flow(
      { provider: 'anthropic', model: 'model-a' },
      { key: 'k', listed: LISTED, pick: line('model-a') },
    );

    await chooseModel(made);

    expect(done).toEqual([]);
  });

  it('says so when the model could not be saved', async () => {
    const { made, done } = flow(
      { provider: 'anthropic' },
      { key: 'k', listed: LISTED, pick: line('model-a'), failKeep: true },
    );

    await chooseModel(made);

    expect(done).toEqual(['warn The model could not be saved to your settings.']);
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
