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
  modelLabel,
  nameProblem,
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
    /** Leaves the list before the provider has answered. */
    leaveEarly?: boolean;
    /** What the settings say once the person has chosen. */
    later?: Settings;
    failKeep?: boolean;
  },
) {
  const done: string[] = [];
  const seen: {
    params?: ListModelsParams;
    signal?: AbortSignal;
    shown?: ModelItems;
    first?: readonly ModelItem[];
    /** Whether the list was told to stop while it was still shown. */
    stoppedWhileShown?: boolean;
  } = {};
  let current = settings;
  const made: ModelPickFlow = {
    settings: () => current,
    readKey: () => Promise.resolve(answers.key),
    list: (params, signal) => {
      seen.params = params;
      seen.signal = signal;
      if (answers.leaveEarly === true) {
        // As a provider that answers only when it is told to stop.
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('listing the models was stopped'));
          });
        });
      }
      const listed = answers.listed ?? { models: [] };
      return listed instanceof Error ? Promise.reject(listed) : Promise.resolve(listed);
    },
    pick: async ({ first, loaded }) => {
      seen.first = first;
      if (answers.leaveEarly === true) {
        seen.stoppedWhileShown = seen.signal?.aborted === true;
        return undefined;
      }
      seen.shown = await loaded;
      seen.stoppedWhileShown = seen.signal?.aborted === true;
      current = answers.later ?? current;
      return answers.pick?.(seen.shown);
    },
    askName: ({ validate }) =>
      Promise.resolve(
        answers.name !== undefined && validate(answers.name) !== undefined
          ? undefined
          : answers.name,
      ),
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
        {
          kind: 'model',
          id: 'model-b',
          label: 'Model B',
          description: 'model-b, in use, default',
          inUse: true,
        },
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

  it('part the characters that would be drawn as an icon, and keep the id as it is', () => {
    const { items } = modelItems(
      { models: [{ id: '$(trash)', name: '$(warning) Named' }, { id: 'a$(b)' }] },
      undefined,
    );

    expect(items.slice(0, 2)).toEqual([
      { kind: 'model', id: '$(trash)', label: '$ (warning) Named', description: '$ (trash)' },
      { kind: 'model', id: 'a$(b)', label: 'a$ (b)', description: '' },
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

  it('changes nothing when the person leaves a list that has filled', async () => {
    const { made, done, seen } = flow({ provider: 'anthropic' }, { key: 'k', listed: LISTED });

    await chooseModel(made);

    expect(done).toEqual([]);
    expect(seen.stoppedWhileShown).toBe(false);
  });

  it('offers a name to be typed while the provider is asked, and stops the asking when the person leaves', async () => {
    const { made, done, seen } = flow({ provider: 'anthropic' }, { key: 'k', leaveEarly: true });

    await chooseModel(made);

    expect(seen.first?.map((item) => item.kind)).toEqual(['type']);
    expect(seen.stoppedWhileShown).toBe(false);
    expect(seen.signal?.aborted).toBe(true);
    expect(done).toEqual([]);
  });

  it('keeps no name that is not one line of plain text', async () => {
    const { made, done } = flow(
      { provider: 'anthropic' },
      { key: 'k', listed: LISTED, pick: typeLine, name: 'two\nlines' },
    );

    await chooseModel(made);

    expect(done).toEqual([]);
  });

  it('keeps nothing when only the address changed while the list was open', async () => {
    const { made, done } = flow(
      { provider: 'openai-compatible', baseUrl: 'https://one.example/v1' },
      {
        key: 'k',
        listed: LISTED,
        pick: line('model-a'),
        later: { provider: 'openai-compatible', baseUrl: 'https://two.example/v1' },
      },
    );

    await chooseModel(made);

    expect(done).toHaveLength(1);
    expect(done[0]).toContain('was not changed');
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

describe('a model name that is typed', () => {
  it('is one line of plain text of a bounded length', () => {
    expect(nameProblem(' my-model:latest ')).toBeUndefined();
    expect(nameProblem('x'.repeat(200))).toBeUndefined();
    expect(nameProblem('x'.repeat(201))).toContain('at most 200');
    expect(nameProblem('two\nlines')).toContain('one line');
    expect(nameProblem('a\u2028b')).toContain('one line');
  });
});

describe('the model as the chat box names it', () => {
  it('is the one chosen, or words for none', () => {
    expect(modelLabel('anthropic', 'model-a')).toBe('model-a');
    expect(modelLabel('anthropic', undefined)).toBe('Default model');
    expect(modelLabel('openai-compatible', undefined)).toBe('Choose a model');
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
