import type { ModelProvider } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { askForApiKey, type KeyFlow, latestOnly, sharedGate } from './apiKeyFlow';

function flow(
  settings: { provider: ModelProvider; model?: string; baseUrl?: string },
  answers: { pick?: ModelProvider; key?: string; failSwitch?: boolean },
) {
  const done: string[] = [];
  const asked: { prompt?: string } = {};
  const made: KeyFlow = {
    settings: () => settings,
    pick: () =>
      Promise.resolve(answers.pick === undefined ? undefined : { provider: answers.pick }),
    askKey: ({ prompt }) => {
      asked.prompt = prompt;
      return Promise.resolve(answers.key);
    },
    store: (provider, key) => {
      done.push(`store ${provider} ${key}`);
      return Promise.resolve();
    },
    useProvider: (provider) => {
      if (answers.failSwitch === true) {
        return Promise.reject(new Error('read-only settings'));
      }
      done.push(`use ${provider}`);
      settings = { provider };
      return Promise.resolve();
    },
    tell: (message) => done.push(`tell ${message}`),
    warn: (message) => done.push(`warn ${message}`),
  };
  return { made, done, asked };
}

describe('asking the person for an API key', () => {
  it('saves the key for the provider in use, trimmed, and changes no setting', async () => {
    const { made, done } = flow({ provider: 'anthropic' }, { pick: 'anthropic', key: ' k1 ' });

    await askForApiKey(made);

    expect(done).toEqual(['store anthropic k1', 'tell The API key for Anthropic is saved.']);
  });

  it('names the host the key is sent to when the settings name an address', async () => {
    const { made, asked } = flow(
      {
        provider: 'openai-compatible',
        model: 'm',
        baseUrl: 'https://models.example/v1/private-part',
      },
      { pick: 'openai-compatible', key: 'k' },
    );

    await askForApiKey(made);

    expect(asked.prompt).toContain('sent only to models.example.');
    expect(asked.prompt).not.toContain('private-part');
  });

  it('clears the address and the model before it saves a key for another provider', async () => {
    const { made, done, asked } = flow(
      { provider: 'openai-compatible', model: 'm', baseUrl: 'https://models.example/v1' },
      { pick: 'anthropic', key: 'k2' },
    );

    await askForApiKey(made);

    // The settings are changed first: the key is never saved beside an address of the other provider.
    expect(done.slice(0, 2)).toEqual(['use anthropic', 'store anthropic k2']);
    expect(done[2]).toContain('were for OpenAI or a compatible server and were cleared');
    expect(asked.prompt).toContain('sent only to Anthropic.');
  });

  it('saves nothing when the provider cannot be changed', async () => {
    const { made, done } = flow(
      { provider: 'openai-compatible', baseUrl: 'https://models.example/v1' },
      { pick: 'anthropic', key: 'k', failSwitch: true },
    );

    await askForApiKey(made);

    expect(done).toHaveLength(1);
    expect(done[0]).toMatch(/^warn .*the key was not saved/);
  });

  it('says so when the key cannot be saved', async () => {
    const { made, done } = flow({ provider: 'anthropic' }, { pick: 'anthropic', key: 'k' });
    made.store = () => Promise.reject(new Error('no keyring'));

    await askForApiKey(made);

    expect(done).toEqual([
      'warn The API key for Anthropic could not be saved in the secret storage of VS Code.',
    ]);
  });

  it('names no empty host for an address that has none', async () => {
    const { made, asked } = flow(
      { provider: 'openai-compatible', model: 'm', baseUrl: 'localhost:1234/v1' },
      { pick: 'openai-compatible', key: 'k' },
    );

    await askForApiKey(made);

    expect(asked.prompt).toContain('sent only to the address in your settings.');
  });

  it('says what else is needed after a key for a compatible server', async () => {
    const { made, done } = flow({ provider: 'anthropic' }, { pick: 'openai-compatible', key: 'k' });

    await askForApiKey(made);

    expect(done.at(-1)).toContain('icode.model');
  });

  it.each([
    ['no provider is picked', { key: 'k' }],
    ['the key box is left', { pick: 'anthropic' as const }],
    ['the key is empty', { pick: 'openai-compatible' as const, key: '  ' }],
  ])('changes nothing when %s', async (_name, answers) => {
    const { made, done } = flow({ provider: 'anthropic' }, answers);

    await askForApiKey(made);

    expect(done).toEqual([]);
  });
});

describe('one run at a time', () => {
  it('drops a request while a run of the same gate is open, and takes the next after it', async () => {
    let finish: () => void = () => undefined;
    const ran: string[] = [];
    const gate = sharedGate();
    const key = gate(() => {
      ran.push('key');
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const model = gate(() => {
      ran.push('model');
      return Promise.resolve();
    });

    const first = key();
    await model();
    await key();
    expect(ran).toEqual(['key']);
    finish();
    await first;
    await model();
    expect(ran).toEqual(['key', 'model']);
  });
});

describe('only the latest look-up', () => {
  it('passes on the answer of the latest run when an earlier one answers late, and nothing of one that fails', async () => {
    const answers: ((value: string) => void)[] = [];
    const passed: string[] = [];
    let fail = false;
    const look = latestOnly(
      () =>
        fail
          ? Promise.reject(new Error('no'))
          : new Promise<string>((resolve) => {
              answers.push(resolve);
            }),
      (found) => passed.push(found),
    );

    look();
    look();
    answers[1]?.('new');
    answers[0]?.('old');
    await Promise.resolve();
    await Promise.resolve();
    expect(passed).toEqual(['new']);

    fail = true;
    look();
    await Promise.resolve();
    await Promise.resolve();
    expect(passed).toEqual(['new']);
  });
});
