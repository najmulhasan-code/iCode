import type { ModelProvider } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { type KeySaveHost, addressProblem, latestOnly, saveKey } from './apiKeyFlow';
import { type KeyPlace, isKeyPlace, keyOwner } from './panelProtocol';

interface Settings {
  provider: ModelProvider;
  model?: string;
  baseUrl?: string;
}

// Keys as the two companies begin theirs, and one nobody's beginning says.
// Put together here, so that no line of this file looks like a real key.
const ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'test'].join('-');
const OPENAI_KEY = 'sk-proj-test';
const PLAIN_KEY = 'sk-plain-test';

/** An editor that does as told, and a record of what was done, in order. */
function host(
  settings: Settings,
  fail: { forget?: boolean; point?: boolean; store?: boolean } = {},
) {
  const done: string[] = [];
  const state = { settings };
  const made: KeySaveHost = {
    settings: () => state.settings,
    forget: (provider) => {
      if (fail.forget === true) {
        return Promise.reject(new Error('no secret storage'));
      }
      done.push(`forget ${provider}`);
      return Promise.resolve();
    },
    pointAt: (provider, baseUrl) => {
      if (fail.point === true) {
        return Promise.reject(new Error('read-only settings'));
      }
      done.push(`point ${provider} ${baseUrl ?? '-'}`);
      state.settings = { provider, ...(baseUrl === undefined ? {} : { baseUrl }) };
      return Promise.resolve();
    },
    store: (provider, key) => {
      if (fail.store === true) {
        return Promise.reject(new Error('no secret storage'));
      }
      done.push(`store ${provider} ${key}`);
      return Promise.resolve();
    },
    tell: (message) => done.push(`tell ${message}`),
    warn: (message) => done.push(`warn ${message}`),
  };
  return { made, done };
}

const KNOWN: KeyPlace = { kind: 'known' };
const OPENAI: KeyPlace = { kind: 'openai' };
const server = (address: string): KeyPlace => ({ kind: 'server', address });

describe('whose key it is', () => {
  it('is said only by a beginning that one company alone uses', () => {
    expect(keyOwner(ANTHROPIC_KEY)).toBe('anthropic');
    expect(keyOwner(`  ${ANTHROPIC_KEY} `)).toBe('anthropic');
    expect(keyOwner(OPENAI_KEY)).toBe('openai');
    expect(keyOwner('sk-svcacct-x')).toBe('openai');
    // A key for managing an account asks no model.
    expect(keyOwner('sk-admin-x')).toBeUndefined();
    expect(keyOwner(PLAIN_KEY)).toBeUndefined();
    expect(keyOwner('sk-or-v1-x')).toBeUndefined();
    expect(keyOwner('')).toBeUndefined();
  });
});

describe('where a key belongs, as a page says it', () => {
  it('is one of three places, and a server has an address', () => {
    expect(isKeyPlace(KNOWN)).toBe(true);
    expect(isKeyPlace(OPENAI)).toBe(true);
    expect(isKeyPlace(server('https://models.example/v1'))).toBe(true);
    expect(isKeyPlace({ kind: 'server' })).toBe(false);
    expect(isKeyPlace({ kind: 'other' })).toBe(false);
    expect(isKeyPlace(undefined)).toBe(false);
  });
});

describe('the address of a server', () => {
  it('is a web address without a user name, a password, a query or a fragment', () => {
    expect(addressProblem(' https://models.example/v1 ')).toBeUndefined();
    expect(addressProblem('http://localhost:11434/v1')).toBeUndefined();
    expect(addressProblem('http://127.0.0.1:8080/v1')).toBeUndefined();
    expect(addressProblem('http://models.example/v1')).toContain(
      'unless the server is on this computer',
    );
    expect(addressProblem('http://192.168.1.20:11434/v1')).toContain('unless the server');
    expect(addressProblem('http://models.localhost/v1')).toContain('unless the server');
    expect(addressProblem('models.example')).toContain('begins with');
    expect(addressProblem('ftp://models.example')).toContain('begins with');
    expect(addressProblem('https://models.example/v1?x=1')).toContain('holds no');
    expect(addressProblem('https://models.example/v1#x')).toContain('holds no');
    expect(addressProblem(`https://${['someone', 'models.example'].join('@')}`)).toContain(
      'holds no',
    );
  });
});

describe('saving a key', () => {
  it('keeps a recognised key for the provider in use, trimmed, and changes no setting', async () => {
    const { made, done } = host({ provider: 'anthropic', model: 'm' });

    expect(await saveKey(made, ` ${ANTHROPIC_KEY} `, KNOWN)).toBe(true);

    expect(done).toEqual([
      `store anthropic ${ANTHROPIC_KEY}`,
      'tell The API key for Anthropic is saved.',
    ]);
  });

  it('moves to the company a recognised key is of: the old key goes first, then the settings, then the key', async () => {
    const { made, done } = host({
      provider: 'openai-compatible',
      model: 'm',
      baseUrl: 'https://models.example/v1',
    });

    expect(await saveKey(made, ANTHROPIC_KEY, KNOWN)).toBe(true);

    expect(done).toEqual([
      'forget anthropic',
      'point anthropic -',
      `store anthropic ${ANTHROPIC_KEY}`,
      'tell The API key for Anthropic is saved. The address and the model in your settings were for what was in use before and were cleared.',
    ]);
  });

  it('sends a recognised OpenAI key to OpenAI itself, also when a server was in use', async () => {
    const { made, done } = host({
      provider: 'openai-compatible',
      baseUrl: 'https://models.example/v1',
    });

    expect(await saveKey(made, OPENAI_KEY, KNOWN)).toBe(true);

    expect(done).toEqual([
      'forget openai-compatible',
      'point openai-compatible -',
      `store openai-compatible ${OPENAI_KEY}`,
      'tell The API key for OpenAI is saved. The address in your settings was for what was in use before and was cleared. To use an address of your own with this key, set "icode.baseUrl" again.',
    ]);
  });

  it('refuses what is not a key alone: a line with its name, a key in quotes, a key of Anthropic inside other text', async () => {
    const { made, done } = host({ provider: 'anthropic' });

    for (const typed of [
      `ANTHROPIC_API_KEY=${ANTHROPIC_KEY}`,
      `"${ANTHROPIC_KEY}"`,
      `key:${ANTHROPIC_KEY}`,
      `x${ANTHROPIC_KEY}`,
    ]) {
      expect(await saveKey(made, typed, OPENAI), typed).toBe(false);
      expect(await saveKey(made, typed, KNOWN), typed).toBe(false);
    }

    expect(done.every((one) => one.startsWith('warn Paste the key alone'))).toBe(true);
    expect(done.join(' ')).not.toContain(ANTHROPIC_KEY);
  });

  it('says that a key was removed when the settings could not be changed after it', async () => {
    const { made, done } = host({ provider: 'anthropic' }, { point: true });

    expect(await saveKey(made, PLAIN_KEY, OPENAI)).toBe(false);

    expect(done[0]).toBe('forget openai-compatible');
    expect(done[1]).toContain('was removed');
  });

  it('changes nothing when the key that was saved before could not be removed', async () => {
    const { made, done } = host({ provider: 'anthropic' }, { forget: true });

    expect(await saveKey(made, PLAIN_KEY, OPENAI)).toBe(false);

    expect(done).toHaveLength(1);
    expect(done[0]).toContain('could not be removed, so nothing was changed');
  });

  it('takes a key that ends in equals signs, and none with one inside', async () => {
    const { made, done } = host({ provider: 'openai-compatible' });

    expect(await saveKey(made, 'abc==', OPENAI)).toBe(true);
    expect(await saveKey(made, 'a=bc', OPENAI)).toBe(false);

    expect(done[0]).toBe('store openai-compatible abc==');
    expect(done[2]).toContain('Paste the key alone');
  });

  it('saves a key for managing an account only for a server the person names', async () => {
    const { made, done } = host({ provider: 'openai-compatible' });

    expect(await saveKey(made, 'sk-admin-x', OPENAI)).toBe(false);
    expect(await saveKey(made, 'sk-admin-x', KNOWN)).toBe(false);

    expect(done).toHaveLength(2);
    expect(done.every((one) => one.includes('managing an OpenAI account'))).toBe(true);
  });

  it('says nothing of an address that the person replaced with another', async () => {
    const { made, done } = host({
      provider: 'openai-compatible',
      model: 'm',
      baseUrl: 'https://models.example/v1',
    });

    expect(await saveKey(made, PLAIN_KEY, server('https://other.example/v1'))).toBe(true);

    expect(done.at(-1)).toBe(
      'tell The API key for other.example is saved. The model in your settings was for what was in use before and was cleared.',
    );
  });

  it('saves a key that is not recognised nowhere until the person says where it belongs', async () => {
    const { made, done } = host({ provider: 'anthropic' });

    expect(await saveKey(made, PLAIN_KEY, KNOWN)).toBe(false);

    expect(done).toHaveLength(1);
    expect(done[0]).toContain('does not recognise');
  });

  it('saves a key that is not recognised for OpenAI when the person says so', async () => {
    const { made, done } = host({ provider: 'anthropic' });

    expect(await saveKey(made, PLAIN_KEY, OPENAI)).toBe(true);

    expect(done.slice(0, 3)).toEqual([
      'forget openai-compatible',
      'point openai-compatible -',
      `store openai-compatible ${PLAIN_KEY}`,
    ]);
  });

  it('never saves a key of Anthropic for OpenAI', async () => {
    const { made, done } = host({ provider: 'anthropic' });

    expect(await saveKey(made, ANTHROPIC_KEY, OPENAI)).toBe(false);

    expect(done).toEqual(['warn This is a key of Anthropic, so it was not saved for OpenAI.']);
  });

  it('saves any key for a server at the address the person gives, and names only its host', async () => {
    const { made, done } = host({ provider: 'anthropic' });

    expect(await saveKey(made, PLAIN_KEY, server(' https://models.example/v1/private-part '))).toBe(
      true,
    );

    expect(done).toEqual([
      'forget openai-compatible',
      'point openai-compatible https://models.example/v1/private-part',
      `store openai-compatible ${PLAIN_KEY}`,
      'tell The API key for models.example is saved.',
    ]);
  });

  it('changes no setting when the server is the one in use', async () => {
    const { made, done } = host({
      provider: 'openai-compatible',
      model: 'm',
      baseUrl: 'https://models.example/v1',
    });

    expect(await saveKey(made, PLAIN_KEY, server('https://models.example/v1'))).toBe(true);

    expect(done).toEqual([
      `store openai-compatible ${PLAIN_KEY}`,
      'tell The API key for models.example is saved.',
    ]);
  });

  it('saves nothing for an address that is not one, an empty key, or a key with a space', async () => {
    const bad = host({ provider: 'anthropic' });
    expect(await saveKey(bad.made, PLAIN_KEY, server('models.example'))).toBe(false);
    expect(await saveKey(bad.made, '   ', KNOWN)).toBe(false);
    expect(await saveKey(bad.made, 'two words', OPENAI)).toBe(false);

    expect(bad.done.every((one) => one.startsWith('warn '))).toBe(true);
    expect(bad.done).toHaveLength(2);
  });

  it('keeps no key when the settings could not be changed, and never repeats the key', async () => {
    const { made, done } = host({ provider: 'openai-compatible' }, { point: true });

    expect(await saveKey(made, ANTHROPIC_KEY, KNOWN)).toBe(false);

    expect(done[0]).toBe('forget anthropic');
    expect(done).toHaveLength(2);
    expect(done[1]).toContain('the key was not saved');
    expect(done.join(' ')).not.toContain(ANTHROPIC_KEY);
  });

  it('says so when the key could not be kept, without repeating it', async () => {
    const { made, done } = host({ provider: 'anthropic' }, { store: true });

    expect(await saveKey(made, ANTHROPIC_KEY, KNOWN)).toBe(false);

    expect(done).toEqual([
      'warn The API key for Anthropic could not be saved in the secret storage of VS Code.',
    ]);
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
    answers[1]?.('second');
    answers[0]?.('first');
    await Promise.resolve();
    expect(passed).toEqual(['second']);

    fail = true;
    look();
    await Promise.resolve();
    expect(passed).toEqual(['second']);
  });
});
