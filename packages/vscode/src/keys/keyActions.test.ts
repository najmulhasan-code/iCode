import { describe, expect, it } from 'vitest';
import { ANTHROPIC_ADDRESS, type ConnectionHost, Connections, OPENAI_ADDRESS } from './connections';
import { KeyActions, type KeyActionsHost, oneAtATime } from './keyActions';

// Put together here, so that no line of this file looks like a real key.
const KEY_A = ['sk', 'ant', 'api03', 'test'].join('-');
const KEY_B = 'sk-proj-test';
const OLD_A = 'icode.apiKey.anthropic';
const OLD_O = 'icode.apiKey.openai-compatible';

/** An editor in memory whose boxes answer as told, and what it showed, in order. */
function editor(answers: { yes?: boolean } = {}) {
  const secrets = new Map<string, string>();
  const fail = { remove: false, store: false };
  const old: ReturnType<ConnectionHost['oldSettings']> = { provider: 'anthropic' };
  const environment: Record<string, string | undefined> = {};
  const kept = () => {
    const map = new Map<string, unknown>();
    return {
      get: (name: string) => map.get(name),
      update: (name: string, value: unknown) => {
        map.set(name, value);
        return Promise.resolve();
      },
    };
  };
  let ids = 0;
  const keys = new Connections({
    secrets: {
      get: (name) => Promise.resolve(secrets.get(name)),
      store: (name, value) => {
        if (fail.store) {
          return Promise.reject(new Error('no secret storage'));
        }
        secrets.set(name, value);
        return Promise.resolve();
      },
      delete: (name) => {
        if (fail.remove) {
          return Promise.reject(new Error('no secret storage'));
        }
        secrets.delete(name);
        return Promise.resolve();
      },
      keys: () => Promise.resolve([...secrets.keys()]),
    },
    shared: kept(),
    here: kept(),
    newId: () => {
      ids += 1;
      return `id-${String(ids)}-00000000`;
    },
    oldSettings: () => old,
    environment: () => environment,
  });
  const shown: string[] = [];
  const host: KeyActionsHost = {
    keys,
    confirm: (question, detail, button) => {
      shown.push(`confirm: ${question} | ${detail} | ${button}`);
      return Promise.resolve(answers.yes === true);
    },
    warn: (message) => shown.push(`warn: ${message}`),
    chosen: (now) => shown.push(`chosen: ${now.info.label}`),
  };
  return { actions: new KeyActions(host), keys, secrets, shown, fail, old, answers, environment };
}

describe('choosing a saved key', () => {
  it('makes the key the one in use and says nothing: the list shows which key that is', async () => {
    const { actions, keys, shown } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const b = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);

    await actions.use(a.id);
    await actions.use(b.id);

    expect(shown).toEqual(['chosen: Anthropic', 'chosen: OpenAI']);
  });

  it('gives a key the name the person typed, and keeps the name it has for one no key may have', async () => {
    const { actions, keys } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);

    await actions.rename(a.id, ' Work ');
    await actions.rename(a.id, '   ');
    await actions.rename(a.id, 'x'.repeat(61));
    // A name that reads as another place than the one the key goes to.
    await actions.rename(a.id, 'OpenAI');
    await actions.rename(a.id, 'api.openai.com');
    await actions.rename(a.id, 'Open Router');
    await actions.rename(a.id, 'Gemini');
    await actions.rename(a.id, 'Grok');
    await actions.rename('id-that-never-was', 'Other');

    expect((await keys.list()).map((one) => one.label)).toEqual(['Work']);
  });

  it('takes no key that is gone, and leaves the one in use as it was', async () => {
    const { actions, keys, shown } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    await keys.use(a.id);

    await actions.use('id-that-never-was');

    expect(shown).toEqual(['warn: This key is no longer saved.']);
    expect((await keys.inUse())?.info.id).toBe(a.id);
  });
});

describe('using a key found in the environment', () => {
  it('makes it the key in use without a question, and says so when it cannot be used', async () => {
    const { actions, keys, shown, environment } = editor();
    environment.GROQ_API_KEY = 'gsk_test';

    await actions.useFound('GROQ_API_KEY');
    await actions.useFound('GROQ_API_KEY');
    await actions.useFound('PATH');

    expect(shown).toEqual([
      'chosen: Groq',
      'chosen: Groq',
      'warn: The key in PATH could not be used.',
    ]);
    expect(await keys.list()).toHaveLength(1);
    expect((await keys.inUse())?.info.from).toBe('GROQ_API_KEY');
  });

  it('is linked only for the host the panel showed', async () => {
    const { actions, keys, shown, environment } = editor();
    environment.OPENAI_API_KEY = KEY_B;
    environment.OPENAI_BASE_URL = 'https://gateway.example/v1';

    await actions.useFound('OPENAI_API_KEY', 'api.openai.com');

    expect(shown).toEqual(['warn: The key in OPENAI_API_KEY could not be used.']);
    expect(await keys.list()).toEqual([]);
  });

  it('says on removal that no copy was kept and the variable stays', async () => {
    const { actions, keys, shown, environment, answers } = editor({ yes: true });
    environment.GROQ_API_KEY = 'gsk_test';
    await actions.useFound('GROQ_API_KEY');

    await actions.remove((await keys.list())[0]?.id ?? '');

    expect(shown[1]).toContain(
      'iCode keeps no copy of this key. GROQ_API_KEY on this computer is not changed',
    );
    expect(answers.yes).toBe(true);
    expect(await keys.list()).toEqual([]);
  });
});

describe('using a model server on this computer', () => {
  it('saves it and makes it the one in use, and says so when it no longer answers', async () => {
    const { actions, keys, shown } = editor();
    const address = 'http://127.0.0.1:1234/v1';

    await actions.useLocal(1234, { port: 1234, address, label: 'LM Studio' });
    await actions.useLocal(8000, undefined);
    await actions.useLocal(8080, {
      port: 8080,
      address: 'http://127.0.0.1:8080/v1',
      label: 'Local server, port 8080',
      needsKey: true,
    });

    expect(shown).toEqual([
      'chosen: LM Studio',
      'warn: No model server that needs no key answers on port 8000 now.',
      'warn: No model server that needs no key answers on port 8080 now.',
    ]);
    expect((await keys.inUse())?.connection).toMatchObject({ address, keyless: true });
  });
});

describe('ticking the keys whose models are listed', () => {
  it('leaves a key out, switches away from it when it is in use, and keeps the last one', async () => {
    const { actions, keys, shown } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const b = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    await keys.use(a.id);
    const listed = async () => (await keys.shown()).map((one) => one.info.label);

    await actions.show(a.id, false);
    expect(await listed()).toEqual(['OpenAI']);
    expect((await keys.inUse())?.info.id).toBe(b.id);
    expect(shown).toEqual(['chosen: OpenAI']);

    await actions.show(b.id, false);
    expect(shown.at(-1)).toBe('warn: At least one key stays ticked.');
    expect(await listed()).toEqual(['OpenAI']);

    await actions.show(a.id, true);
    expect(await listed()).toEqual(['Anthropic', 'OpenAI']);
    // A key that is not in use is left out without a switch.
    await actions.show(a.id, false);
    expect((await keys.inUse())?.info.id).toBe(b.id);
  });
});

describe('removing a saved key', () => {
  it('is done only when the person says so to the editor itself', async () => {
    const no = editor({ yes: false });
    const a = await no.keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);

    await no.actions.remove(a.id);

    expect(no.shown).toEqual([
      'confirm: Remove the saved key "Anthropic" for api.anthropic.com? | iCode forgets the key. The key itself stays valid until you revoke it at the provider. | Remove',
    ]);
    expect(await no.keys.list()).toHaveLength(1);

    no.answers.yes = true;
    await no.actions.remove(a.id);

    expect(await no.keys.list()).toEqual([]);
  });

  it('says what follows for this window when the key is the one in use', async () => {
    const { actions, keys, shown } = editor({ yes: true });
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    await keys.use(a.id);

    await actions.remove(a.id);

    expect(shown[0]).toContain('No key is in use in this window afterwards.');
    expect(await keys.inUse()).toBeUndefined();
  });

  it('asks nothing for a key that is not saved, and says so when a key could not be removed', async () => {
    const { actions, keys, shown, fail } = editor({ yes: true });
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);

    await actions.remove('id-that-never-was');
    expect(shown).toEqual([]);

    fail.remove = true;
    await actions.remove(a.id);

    expect(shown[1]).toBe('warn: The key "Anthropic" could not be removed.');
    expect(await keys.list()).toHaveLength(1);
  });
});

describe('a key of an earlier version', () => {
  it('gets its address only when the person says so to the editor itself, which names the host and the whole address', async () => {
    const { actions, keys, secrets, shown, old, answers } = editor({ yes: false });
    secrets.set(OLD_A, KEY_A);
    old.baseUrl = 'https://gateway.example/team/v1';

    await actions.keepOld('anthropic', 'suggested');

    expect(shown).toEqual([
      'confirm: Use the key saved by an earlier version (Anthropic) for gateway.example? | https://gateway.example/team/v1\n\nThe key will be sent only to this address. It is saved for it as a key of its own, and the copy of the earlier version is then removed. | Use it there',
    ]);
    expect(await keys.list()).toEqual([]);
    expect(secrets.get(OLD_A)).toBe(KEY_A);

    answers.yes = true;
    await actions.keepOld('anthropic', 'suggested');

    const now = await keys.inUse();
    expect(now?.connection).toMatchObject({
      provider: 'anthropic',
      address: 'https://gateway.example/team/v1',
      key: KEY_A,
    });
    expect(secrets.has(OLD_A)).toBe(false);
  });

  it('goes to the company itself, or to an address the person types, as they choose', async () => {
    const own = editor({ yes: true });
    own.secrets.set(OLD_O, KEY_B);
    await own.actions.keepOld('openai-compatible', 'own');
    expect((await own.keys.inUse())?.connection.address).toBe(OPENAI_ADDRESS);

    const other = editor({ yes: true });
    other.secrets.set(OLD_O, KEY_B);
    await other.actions.keepOld('openai-compatible', 'other', ' HTTPS://Models.Example/v1/ ');
    expect(other.shown[0]).toContain('for models.example? | https://models.example/v1');
    expect((await other.keys.inUse())?.connection.address).toBe('https://models.example/v1');
  });

  it('is asked about nothing, and goes nowhere, for an address no key may be sent to', async () => {
    const { actions, keys, secrets, shown } = editor({ yes: true });
    secrets.set(OLD_O, KEY_B);

    await actions.keepOld('openai-compatible', 'other', 'http://models.example/v1');
    await actions.keepOld('openai-compatible', 'other');
    await actions.keepOld('openai-compatible', 'suggested');
    await actions.keepOld('anthropic', 'own');

    expect(shown.filter((line) => line.startsWith('confirm'))).toEqual([]);
    expect(await keys.list()).toEqual([]);
    expect(secrets.get(OLD_O)).toBe(KEY_B);
  });

  it('does not take the place of a key that is in use, and stays as it was when it could not be saved', async () => {
    const { actions, keys, secrets, shown, fail } = editor({ yes: true });
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    await keys.use(a.id);
    secrets.set(OLD_O, KEY_B);

    fail.store = true;
    await actions.keepOld('openai-compatible', 'own');
    expect(shown.at(-1)).toBe('warn: The key could not be saved. It is as it was.');
    expect(secrets.get(OLD_O)).toBe(KEY_B);

    fail.store = false;
    await actions.keepOld('openai-compatible', 'own');

    expect(await keys.list()).toHaveLength(2);
    expect((await keys.inUse())?.info.id).toBe(a.id);
  });

  it('is removed only when the person says so to the editor itself', async () => {
    const { actions, secrets, shown, answers } = editor({ yes: false });
    secrets.set(OLD_A, KEY_A);

    await actions.removeOld('openai-compatible');
    expect(shown).toEqual([]);

    await actions.removeOld('anthropic');
    expect(shown).toEqual([
      'confirm: Remove the key saved by an earlier version (Anthropic)? | iCode forgets the key. The key itself stays valid until you revoke it at the provider. | Remove',
    ]);
    expect(secrets.get(OLD_A)).toBe(KEY_A);

    answers.yes = true;
    await actions.removeOld('anthropic');
    expect(secrets.has(OLD_A)).toBe(false);
  });
});

describe('what a person asks of their keys', () => {
  it('runs one at a time: what is asked while another runs is not kept for later', async () => {
    const done: string[] = [];
    const act = oneAtATime(
      () => done.push('told'),
      () => done.push('failed'),
    );
    let finish = (): void => undefined;
    const first = new Promise<void>((resolve) => {
      finish = resolve;
    });

    expect(act(() => first.then(() => void done.push('first')))).toBe(true);
    expect(act(() => Promise.resolve(void done.push('second')))).toBe(false);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(done).toEqual(['first', 'told']);
    expect(act(() => Promise.reject(new Error('no')))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toEqual(['first', 'told', 'failed', 'told']);
    expect(act(() => Promise.resolve())).toBe(true);
  });
});
