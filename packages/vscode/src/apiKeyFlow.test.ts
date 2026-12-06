import type { ModelProvider } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { type KeyEntryHost, type KeyPlace, enterKey, keyWords, latestOnly } from './apiKeyFlow';
import { ANTHROPIC_ADDRESS, OPENAI_ADDRESS } from './connections';
import { keyOwner } from './panelProtocol';

// Put together here, so that no line of this file looks like a real key.
const ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'test'].join('-');
const OPENAI_KEY = 'sk-proj-test';
const PLAIN_KEY = 'sk-plain-test';

/** An editor whose boxes answer as told, and a record of what was done, in order. */
function host(answers: { key?: string; place?: KeyPlace; address?: string; fail?: boolean }) {
  const done: string[] = [];
  const said: string[] = [];
  const made: KeyEntryHost = {
    askKey: (says) => {
      done.push('ask key');
      if (answers.key !== undefined) {
        said.push(says(answers.key).words);
      }
      return Promise.resolve(answers.key);
    },
    askPlace: () => {
      done.push('ask place');
      return Promise.resolve(answers.place);
    },
    askAddress: (problem) => {
      done.push(`ask address ${problem(answers.address ?? '') ?? 'fine'}`);
      return Promise.resolve(answers.address);
    },
    add: (provider: ModelProvider, address, key) => {
      if (answers.fail === true) {
        return Promise.reject(new Error('no secret storage'));
      }
      done.push(`add ${provider} ${address} ${key}`);
      return Promise.resolve({ id: 'id-1', provider, address, label: 'x' });
    },
    warn: (message) => done.push(`warn ${message}`),
  };
  return { made, done, said };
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
});

describe('what the password box says of what is typed', () => {
  it('names where a recognised key will be sent, before it is saved', () => {
    expect(keyWords(ANTHROPIC_KEY)).toEqual({
      words: 'A key of Anthropic. It will be sent only to api.anthropic.com.',
      ok: true,
    });
    expect(keyWords(` ${OPENAI_KEY} `)).toEqual({
      words: 'A key of OpenAI. It will be sent only to api.openai.com.',
      ok: true,
    });
    expect(keyWords(PLAIN_KEY)).toEqual({
      words: 'iCode does not recognise this key. Press Enter to say where it belongs.',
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
});

describe('a key with something unseen in it', () => {
  it('is refused, since every key is plain characters', () => {
    for (const typed of [`sk-plain\u200b-test`, `sk-plain\u0000test`, `sk-pl\u0430in-test`]) {
      expect(keyWords(typed)).toEqual({
        words: 'Paste the key alone, without a name, quotes or spaces.',
        ok: false,
      });
    }
  });
});

describe('giving a key', () => {
  it('saves a recognised key for its company at once, and asks nothing more', async () => {
    const anthropic = host({ key: ` ${ANTHROPIC_KEY} ` });
    const openai = host({ key: OPENAI_KEY });

    expect(await enterKey(anthropic.made)).toMatchObject({ address: ANTHROPIC_ADDRESS });
    await enterKey(openai.made);

    expect(anthropic.done).toEqual([
      'ask key',
      `add anthropic ${ANTHROPIC_ADDRESS} ${ANTHROPIC_KEY}`,
    ]);
    expect(openai.done).toEqual([
      'ask key',
      `add openai-compatible ${OPENAI_ADDRESS} ${OPENAI_KEY}`,
    ]);
  });

  it('saves a key it does not recognise nowhere until the person says where it belongs', async () => {
    const left = host({ key: PLAIN_KEY });
    const openai = host({ key: PLAIN_KEY, place: 'openai' });

    expect(await enterKey(left.made)).toBeUndefined();
    await enterKey(openai.made);

    expect(left.done).toEqual(['ask key', 'ask place']);
    expect(openai.done).toEqual([
      'ask key',
      'ask place',
      `add openai-compatible ${OPENAI_ADDRESS} ${PLAIN_KEY}`,
    ]);
  });

  it.each([
    ['openai-server' as const, 'openai-compatible'],
    ['anthropic-server' as const, 'anthropic'],
  ])('saves a key for a %s at the address the person types', async (place, provider) => {
    const { made, done } = host({ key: PLAIN_KEY, place, address: ' https://models.example/v1/ ' });

    await enterKey(made);

    expect(done).toEqual([
      'ask key',
      'ask place',
      'ask address fine',
      `add ${provider} https://models.example/v1 ${PLAIN_KEY}`,
    ]);
  });

  it('saves nothing when the person leaves a box, or for an address no key may be sent to', async () => {
    const noKey = host({});
    const noAddress = host({ key: PLAIN_KEY, place: 'openai-server' });
    const plain = host({
      key: PLAIN_KEY,
      place: 'openai-server',
      address: 'http://models.example',
    });
    const notAKey = host({ key: `KEY=${PLAIN_KEY}` });

    for (const one of [noKey, noAddress, plain, notAKey]) {
      expect(await enterKey(one.made)).toBeUndefined();
      expect(one.done.some((line) => line.startsWith('add '))).toBe(false);
    }
    expect(notAKey.done).toEqual(['ask key']);
  });

  it('says so when the key could not be kept, without repeating it', async () => {
    const { made, done } = host({ key: ANTHROPIC_KEY, fail: true });

    expect(await enterKey(made)).toBeUndefined();

    expect(done).toEqual([
      'ask key',
      'warn The API key for api.anthropic.com could not be saved in the secret storage of the editor.',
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
