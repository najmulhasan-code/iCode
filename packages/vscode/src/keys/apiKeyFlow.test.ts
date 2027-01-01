import type { ModelProvider } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { type KeySaveHost, latestOnly, saveKey } from './apiKeyFlow';
import { ANTHROPIC_ADDRESS, OPENAI_ADDRESS, keyServer, keyWords, labelProblem } from './keyRules';
import { keyOwner } from '../panelProtocol';

// Put together here, so that no line of this file looks like a real key.
const ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'test'].join('-');
const OPENAI_KEY = 'sk-proj-test';
const PLAIN_KEY = 'sk-plain-test';

/** What saves a key, and a record of what it was asked to do. */
function host(fail = false) {
  const done: string[] = [];
  const made: KeySaveHost = {
    add: (provider: ModelProvider, address: string, key: string) => {
      if (fail) {
        return Promise.reject(new Error('no secret storage'));
      }
      done.push(`add ${provider} ${address} ${key}`);
      return Promise.resolve({ id: 'id-1-0000', provider, address, label: 'A key' });
    },
    warn: (message) => {
      done.push(`warn ${message}`);
    },
  };
  return { made, done };
}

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

  it('is said for a provider it knows by the beginning its keys have, and never by that beginning alone', () => {
    const keys: Record<string, string> = {
      openrouter: 'sk-or-v1-test',
      groq: 'gsk_test',
      fireworks: 'fw_test',
      cerebras: 'csk-test',
      xai: 'xai-test',
      gemini: 'AIzatest',
    };
    for (const [server, key] of Object.entries(keys)) {
      expect(keyServer(` ${key} `), key).toBe(server);
    }
    for (const other of ['sk-or-v1-', 'gsk_', 'aiza-test', PLAIN_KEY, OPENAI_KEY, ANTHROPIC_KEY]) {
      expect(keyServer(other), other).toBeUndefined();
    }
    expect(labelProblem(`gsk_${'a'.repeat(16)}`)).toBe(
      'This looks like a key. A name is a word of your own.',
    );
    // A short name with such a beginning is a name.
    expect(labelProblem('gsk_team')).toBeUndefined();
  });
});

describe('what is said of a key while it is typed', () => {
  it('names where a recognised key will be sent, before it is saved', () => {
    expect(keyWords(ANTHROPIC_KEY)).toEqual({
      words: 'Anthropic key. Sent only to api.anthropic.com.',
      ok: true,
    });
    expect(keyWords(` ${OPENAI_KEY} `)).toEqual({
      words: 'OpenAI key. Sent only to api.openai.com.',
      ok: true,
    });
    expect(keyWords('gsk_test')).toEqual({
      words: 'Groq key. Sent only to api.groq.com.',
      ok: true,
    });
    expect(keyWords(PLAIN_KEY)).toEqual({
      words: 'Choose the provider of this key.',
      ok: true,
    });
  });

  it('refuses what is not a key alone, and never repeats what was typed', () => {
    const refused = [
      `ANTHROPIC_API_KEY=${ANTHROPIC_KEY}`,
      `"${ANTHROPIC_KEY}"`,
      `key:${ANTHROPIC_KEY}`,
      `x${ANTHROPIC_KEY}`,
      'two words',
      'a=bc',
      'k'.repeat(513),
      'sk-admin-x',
      '',
      '   ',
    ];
    for (const typed of refused) {
      const said = keyWords(typed);
      expect(said.ok, typed).toBe(false);
      expect(typed.trim() === '' || !said.words.includes(typed.trim()), typed).toBe(true);
    }
    // An equals sign at the end is part of some keys.
    expect(keyWords('abc==').ok).toBe(true);
  });

  it('refuses a key with something unseen in it, since every key is plain characters', () => {
    for (const typed of [`sk-plain\u200b-test`, `sk-plain\u0000test`, `sk-pl\u0430in-test`]) {
      expect(keyWords(typed)).toEqual({
        words: 'Paste only the key, without quotes or spaces.',
        ok: false,
      });
    }
  });
});

describe('saving a key that was typed', () => {
  it('sends a recognised key to its company alone, whatever place and address come with it', async () => {
    const anthropic = host();
    const openai = host();

    expect(await saveKey(anthropic.made, ` ${ANTHROPIC_KEY} `)).toMatchObject({
      address: ANTHROPIC_ADDRESS,
    });
    await saveKey(openai.made, OPENAI_KEY, 'openai-server', 'https://elsewhere.example/v1');
    await saveKey(anthropic.made, ANTHROPIC_KEY, 'openai', 'https://elsewhere.example/v1');

    expect(anthropic.done).toEqual([
      `add anthropic ${ANTHROPIC_ADDRESS} ${ANTHROPIC_KEY}`,
      `add anthropic ${ANTHROPIC_ADDRESS} ${ANTHROPIC_KEY}`,
    ]);
    expect(openai.done).toEqual([`add openai-compatible ${OPENAI_ADDRESS} ${OPENAI_KEY}`]);

    // So is a key of a provider known by its beginning, whatever place the page names.
    const xai = host();
    await saveKey(xai.made, 'xai-test', 'openai-server', 'https://elsewhere.example/v1');
    await saveKey(xai.made, 'xai-test', 'groq');
    await saveKey(xai.made, 'xai-test');
    expect(xai.done).toEqual(Array(3).fill('add openai-compatible https://api.x.ai/v1 xai-test'));
  });

  it('saves a key for a provider it knows at the address that provider documents, whatever address comes with it', async () => {
    const { made, done } = host();

    await saveKey(made, PLAIN_KEY, 'openrouter', 'https://elsewhere.example/v1');
    await saveKey(made, PLAIN_KEY, 'gemini');

    expect(done).toEqual([
      `add openai-compatible https://openrouter.ai/api/v1 ${PLAIN_KEY}`,
      `add openai-compatible https://generativelanguage.googleapis.com/v1beta/openai ${PLAIN_KEY}`,
    ]);
  });

  it('saves a key it does not recognise nowhere until a place is chosen', async () => {
    const left = host();
    const openai = host();

    expect(await saveKey(left.made, PLAIN_KEY)).toBeUndefined();
    await saveKey(openai.made, PLAIN_KEY, 'openai');

    expect(left.done).toEqual([]);
    expect(openai.done).toEqual([`add openai-compatible ${OPENAI_ADDRESS} ${PLAIN_KEY}`]);
  });

  it.each([
    ['openai-server' as const, 'openai-compatible'],
    ['anthropic-server' as const, 'anthropic'],
  ])('saves a key for a %s at the address the person typed', async (place, provider) => {
    const { made, done } = host();

    await saveKey(made, PLAIN_KEY, place, ' https://models.example/v1/ ');

    expect(done).toEqual([`add ${provider} https://models.example/v1 ${PLAIN_KEY}`]);
  });

  it('saves nothing without an address, for an address no key may be sent to, or for what is not a key', async () => {
    const { made, done } = host();

    expect(await saveKey(made, PLAIN_KEY, 'openai-server')).toBeUndefined();
    expect(
      await saveKey(made, PLAIN_KEY, 'openai-server', 'http://models.example'),
    ).toBeUndefined();
    expect(await saveKey(made, `KEY=${PLAIN_KEY}`, 'openai')).toBeUndefined();
    expect(await saveKey(made, '', 'openai')).toBeUndefined();

    expect(done).toEqual([]);
  });

  it('says so when the key could not be kept, without repeating it', async () => {
    const { made, done } = host(true);

    expect(await saveKey(made, ANTHROPIC_KEY)).toBeUndefined();

    expect(done).toEqual(['warn The key for api.anthropic.com could not be saved.']);
  });
});

describe('only the latest look-up', () => {
  it('passes on the answer of the latest run when an earlier one answers late, and says when it fails', async () => {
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
      () => passed.push('failed'),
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
    expect(passed).toEqual(['second', 'failed']);
  });
});
