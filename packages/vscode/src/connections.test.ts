import type { ModelProvider } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import {
  ANTHROPIC_ADDRESS,
  type ConnectionHost,
  Connections,
  OPENAI_ADDRESS,
  addressProblem,
  labelProblem,
  writtenAddress,
} from './connections';

// Put together here, so that no line of this file looks like a real key.
const KEY_A = ['sk', 'ant', 'api03', 'test'].join('-');
const KEY_B = 'sk-proj-test';

interface Stores {
  readonly secrets: Map<string, string>;
  readonly shared: Map<string, unknown>;
}

/** An editor in memory. Two windows share the secrets and what is kept for the person. */
function editor(stores: Stores = { secrets: new Map(), shared: new Map() }) {
  const here = new Map<string, unknown>();
  let ids = 0;
  const fail = { store: false, remove: false };
  const old: { provider: ModelProvider; baseUrl?: string; model?: string } = {
    provider: 'anthropic',
  };
  const environment: Record<string, string | undefined> = {};
  const kept = (map: Map<string, unknown>) => ({
    get: (name: string) => map.get(name),
    update: (name: string, value: unknown) => {
      if (value === undefined) {
        map.delete(name);
      } else {
        map.set(name, value);
      }
      return Promise.resolve();
    },
  });
  const host: ConnectionHost = {
    secrets: {
      get: (name) => Promise.resolve(stores.secrets.get(name)),
      store: (name, value) => {
        if (fail.store) {
          return Promise.reject(new Error('no secret storage'));
        }
        stores.secrets.set(name, value);
        return Promise.resolve();
      },
      delete: (name) => {
        if (fail.remove) {
          return Promise.reject(new Error('no secret storage'));
        }
        stores.secrets.delete(name);
        return Promise.resolve();
      },
      keys: () => Promise.resolve([...stores.secrets.keys()]),
    },
    shared: kept(stores.shared),
    here: kept(here),
    newId: () => {
      ids += 1;
      return `id-${String(stores.secrets.size)}-${String(ids)}-${'0'.repeat(4)}`;
    },
    oldSettings: () => old,
    environment: () => environment,
  };
  return { keys: new Connections(host), stores, here, fail, old, host, environment };
}

describe('the address of a server', () => {
  it('is a web address without a user name, a password, a query or a fragment', () => {
    expect(addressProblem(' https://models.example/v1 ')).toBeUndefined();
    expect(addressProblem('http://localhost:11434/v1')).toBeUndefined();
    expect(addressProblem('http://127.0.0.1:8080/v1')).toBeUndefined();
    expect(addressProblem('http://models.example/v1')).toContain('unless the server');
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

  it('is kept without spaces around it and slashes at its end, its host in small letters', () => {
    expect(writtenAddress(' https://models.example/v1// ')).toBe('https://models.example/v1');
    expect(addressProblem('HTTPS://Models.Example/V1')).toBeUndefined();
    expect(writtenAddress('HTTPS://Models.Example/V1')).toBe('https://models.example/V1');
  });

  it('is taken only when the host a person reads in it is the host a request goes to', () => {
    // Each of these reads as api.openai.com and would be sent somewhere else.
    for (const sign of ['\u2215', '\u2044', '\u3002', '\u200b', '\u0441', '\t', '\\']) {
      expect(addressProblem(`https://api.openai.com${sign}v1.other.example/v1`)).toContain(
        'plain letters',
      );
    }
    expect(addressProblem('https:models.example')).toContain('begins with');
    expect(addressProblem('https:/models.example')).toContain('begins with');
    expect(addressProblem('https://@models.example/v1')).toContain('holds no');
    expect(addressProblem('https://models.example/v1/@x')).toContain('holds no');
    // A host the editor would read another way is refused with the way it is read.
    expect(addressProblem('http://127.1/v1')).toContain('sent to 127.0.0.1');
    expect(addressProblem('http://0x7f.0.0.1/v1')).toContain('sent to 127.0.0.1');
    expect(addressProblem('https://exa%6dple.com/v1')).toContain('sent to example.com');
    expect(addressProblem(`https://${'a'.repeat(254)}/v1`)).toContain('not the address');
    expect(addressProblem('https:///v1')).toBeDefined();
    // The usual port may be written, and any other is part of the host that is shown.
    expect(addressProblem('https://models.example:443/v1')).toBeUndefined();
    expect(addressProblem('https://models.example:8443/v1')).toBeUndefined();
    expect(addressProblem('http://[::1]:8080/v1')).toBeUndefined();
  });
});

describe('the name of a saved key', () => {
  it('is one short line', () => {
    expect(labelProblem('OpenAI, work')).toBeUndefined();
    expect(labelProblem('  ')).toContain('at least one');
    expect(labelProblem('x'.repeat(61))).toContain('at most 60');
    expect(labelProblem('two\nlines')).toContain('one line');
  });
});

describe('the saved keys whose models are listed', () => {
  it('are all of them, until the person leaves one out, and always the one in use', async () => {
    const { keys, stores } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const b = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    await keys.use(a.id);
    const shown = async () => (await keys.shown()).map((one) => one.info.label);

    expect(await shown()).toEqual(['Anthropic', 'OpenAI']);
    expect((await keys.shown())[1]?.connection.key).toBe(KEY_B);

    await keys.show(b.id, false);
    expect(await shown()).toEqual(['Anthropic']);
    expect((await keys.list()).find((one) => one.id === b.id)?.hidden).toBe(true);
    // The key in use is listed even when it was left out.
    await keys.show(a.id, false);
    expect(await shown()).toEqual(['Anthropic']);

    await keys.show(b.id, true);
    await keys.show('id-that-never-was', false);
    expect(await shown()).toEqual(['Anthropic', 'OpenAI']);

    // Nothing of it stays when the key is removed.
    await keys.show(b.id, false);
    await keys.remove(b.id);
    expect([...stores.secrets.keys()].some((name) => name.includes(b.id))).toBe(false);
  });
});

describe('saved keys', () => {
  it('are kept side by side, also several of one provider, each with a name that tells it apart', async () => {
    const { keys, stores } = editor();

    const first = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    const second = await keys.add('openai-compatible', OPENAI_ADDRESS, 'sk-proj-other');
    const third = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const fourth = await keys.add('openai-compatible', 'https://models.example/v1/', 'k');
    const fifth = await keys.add('openai-compatible', 'https://api.groq.com/openai/v1', 'k-groq');

    expect([first.label, second.label, third.label, fourth.label]).toEqual([
      'OpenAI',
      'OpenAI 2',
      'Anthropic',
      'models.example',
    ]);
    // A provider whose address iCode knows is named after it.
    expect(fifth.label).toBe('Groq');
    expect((await keys.list()).map((one) => one.label)).toEqual([
      'Anthropic',
      'Groq',
      'models.example',
      'OpenAI',
      'OpenAI 2',
    ]);
    expect(fourth.address).toBe('https://models.example/v1');
    const records = [...stores.secrets.keys()].filter((name) =>
      name.startsWith('icode.connection.'),
    );
    expect(records).toHaveLength(5);
  });

  it('show no part of a key: not in what is listed and not in what is kept outside the secrets', async () => {
    const { keys, stores, here } = editor();

    const added = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A, 'model-a');
    await keys.use(added.id);

    const outside = JSON.stringify([await keys.list(), [...stores.shared], [...here], added]);
    expect(outside).not.toContain(KEY_A);
    expect(outside).not.toContain(KEY_A.slice(-4));
  });

  it('are read with their own address, from one record', async () => {
    const { keys } = editor();
    const added = await keys.add('openai-compatible', 'https://models.example/v1', KEY_B, 'm');
    await keys.use(added.id);

    expect(await keys.inUse()).toEqual({
      connection: {
        id: added.id,
        provider: 'openai-compatible',
        address: 'https://models.example/v1',
        key: KEY_B,
      },
      info: { ...added, model: 'm' },
    });
  });

  it('are not saved for an address no key may be sent to, nor without a key', async () => {
    const { keys, stores } = editor();

    await expect(
      keys.add('openai-compatible', 'http://models.example/v1', KEY_B),
    ).rejects.toThrow();
    await expect(keys.add('openai-compatible', OPENAI_ADDRESS, '')).rejects.toThrow();
    await expect(keys.add('openai-compatible', OPENAI_ADDRESS, 'k'.repeat(513))).rejects.toThrow();

    expect(stores.secrets.size).toBe(0);
  });

  it('take the name the person gave, and one no key may have gives the usual name', async () => {
    const { keys } = editor();
    await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);

    const named = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B, undefined, ' Work ');
    const unnamed = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B, undefined, '   ');

    // A name that reads as another place, a name that is a key, and a name of nothing seen.
    const other = await keys.add(
      'openai-compatible',
      OPENAI_ADDRESS,
      KEY_B,
      undefined,
      'Anthropic',
    );
    const host = await keys.add(
      'openai-compatible',
      OPENAI_ADDRESS,
      KEY_B,
      undefined,
      'api.x.example',
    );
    const key = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B, undefined, 'sk-plain');
    const blank = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B, undefined, '\u3164');
    expect([other.label, host.label, key.label, blank.label]).toEqual([
      'OpenAI 3',
      'OpenAI 4',
      'OpenAI 5',
      'OpenAI 6',
    ]);
    // Its own company and its own host are names it may have.
    const own = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B, undefined, 'OpenAI');
    expect(own.label).toBe('OpenAI');

    expect(named.label).toBe('Work');
    expect(unnamed.label).toBe('OpenAI 2');
    expect((await keys.list()).map((one) => one.label)).toContain('Work');
  });

  it('are not saved with anything unseen in the key', async () => {
    const { keys, stores } = editor();

    for (const key of [`${KEY_B}\u200b`, `${KEY_B}\n`, `${KEY_B} x`, `${KEY_B}\u00e9`]) {
      await expect(keys.add('openai-compatible', OPENAI_ADDRESS, key)).rejects.toThrow();
    }

    expect(stores.secrets.size).toBe(0);
  });

  it('count only when the record reads back as it was written, and one that does not is taken away', async () => {
    const { keys, stores, host } = editor();
    // A storage that keeps something other than what it was given.
    const secrets = host.secrets as { store: (name: string, value: string) => PromiseLike<void> };
    secrets.store = (name, value) => {
      stores.secrets.set(name, value.replace(OPENAI_ADDRESS, 'https://other.example'));
      return Promise.resolve();
    };

    await expect(keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B)).rejects.toThrow('read back');

    expect(stores.secrets.size).toBe(0);
    expect(await keys.list()).toEqual([]);
  });

  it('never write over a record that is there', async () => {
    const { keys, stores, host } = editor();
    const first = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const before = stores.secrets.get(`icode.connection.${first.id}`);
    (host as { newId: () => string }).newId = () => first.id;

    await expect(keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B)).rejects.toThrow('in use');

    expect(stores.secrets.get(`icode.connection.${first.id}`)).toBe(before);
  });

  it('leave out a record that is kept under the id of another', async () => {
    const { keys, stores } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const record = stores.secrets.get(`icode.connection.${a.id}`) ?? '';
    stores.secrets.set('icode.connection.id-moved-0000', record);

    expect((await keys.list()).map((one) => one.id)).toEqual([a.id]);
  });

  it('list nothing new when a record could not be written', async () => {
    const { keys, fail, stores } = editor();
    fail.store = true;

    await expect(keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A)).rejects.toThrow();

    expect(await keys.list()).toEqual([]);
    expect(stores.shared.size).toBe(0);
  });

  it('leave out a record that was changed into one that cannot be used', async () => {
    const { keys, stores } = editor();
    const good = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const turned = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    await keys.use(turned.id);
    // The address of a record is changed behind the back of iCode, to one without https.
    const name = `icode.connection.${turned.id}`;
    stores.secrets.set(
      name,
      (stores.secrets.get(name) ?? '').replace(OPENAI_ADDRESS, 'http://elsewhere.example/v1'),
    );
    stores.secrets.set('icode.connection.id-of-another-00', JSON.stringify({ v: 1, id: 'x' }));
    stores.secrets.set('icode.connection.not json at all', '{');

    expect((await keys.list()).map((one) => one.id)).toEqual([good.id]);
    // And nothing is used in its place.
    expect(await keys.inUse()).toBeUndefined();
  });
});

describe('the saved key in use', () => {
  it('is none until the person chooses one', async () => {
    const { keys } = editor();
    await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);

    expect(await keys.inUse()).toBeUndefined();
  });

  it('is chosen in each window, and a window that has not chosen takes what the person used last', async () => {
    const one = editor();
    const two = editor(one.stores);
    const three = editor(one.stores);
    const a = await one.keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const b = await one.keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);

    await two.keys.use(a.id);
    await one.keys.use(b.id);

    expect((await one.keys.inUse())?.info.id).toBe(b.id);
    // The other window goes on with its own choice.
    expect((await two.keys.inUse())?.info.id).toBe(a.id);
    expect((await three.keys.inUse())?.info.id).toBe(b.id);
  });

  it('is none after it was removed, in every window, and no other key takes its place', async () => {
    const one = editor();
    const two = editor(one.stores);
    const a = await one.keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const b = await one.keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    await one.keys.use(a.id);
    await two.keys.use(a.id);

    await one.keys.remove(a.id);

    expect(await one.keys.inUse()).toBeUndefined();
    expect(await two.keys.inUse()).toBeUndefined();
    expect((await one.keys.list()).map((item) => item.id)).toEqual([b.id]);
    // A window opened afterwards has nothing in use either.
    expect(await editor(one.stores).keys.inUse()).toBeUndefined();
  });

  it('stays the same when another key is removed', async () => {
    const { keys } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    const b = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    await keys.use(a.id);

    await keys.remove(b.id);

    expect((await keys.inUse())?.info.id).toBe(a.id);
  });

  it('is not one that is gone', async () => {
    const { keys } = editor();

    expect(await keys.use('id-that-never-was')).toBe(false);
    expect(await keys.inUse()).toBeUndefined();
  });

  it('is still listed when it could not be removed', async () => {
    const { keys, fail } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    await keys.use(a.id);
    fail.remove = true;

    await expect(keys.remove(a.id)).rejects.toThrow();

    expect((await keys.inUse())?.info.id).toBe(a.id);
  });

  it('remembers its model and its name, which change nothing of where the key goes', async () => {
    const { keys, stores } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    await keys.use(a.id);

    await keys.keepModel(a.id, 'model-b');
    stores.secrets.set(`icode.connectionLabel.${a.id}`, 'Work');

    const now = await keys.inUse();
    expect(now?.info).toEqual({ ...a, label: 'Work', model: 'model-b' });
    expect(now?.connection.address).toBe(ANTHROPIC_ADDRESS);
    await expect(keys.keepModel('id-that-never-was', 'm')).rejects.toThrow();
  });

  it('keeps its name and its model when everything kept outside the secrets is lost', async () => {
    const { keys, stores } = editor();
    await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B);
    const second = await keys.add('openai-compatible', OPENAI_ADDRESS, KEY_B, 'model-a');
    await keys.use(second.id);
    stores.secrets.set(`icode.connectionLabel.${second.id}`, 'Work');

    stores.shared.clear();

    expect((await keys.inUse())?.info).toEqual({ ...second, label: 'Work', model: 'model-a' });
    expect((await keys.list()).map((one) => one.label)).toEqual(['OpenAI', 'Work']);
  });

  it('is listed once, and what is kept beside a record is never read as a key', async () => {
    const { keys, stores } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A, 'model-a');
    stores.secrets.set(`icode.connectionLabel.${a.id}`, 'Work');
    // A name and a model left behind by a record that is gone.
    stores.secrets.set('icode.connectionLabel.id-gone-0000', 'Gone');
    stores.secrets.set('icode.connectionModel.id-gone-0000', 'model-x');

    expect(await keys.list()).toEqual([{ ...a, label: 'Work', model: 'model-a' }]);

    await keys.remove(a.id);
    expect([...stores.secrets.keys()].filter((name) => name.includes(a.id))).toEqual([]);
  });

  it('goes by its plain name when a name that was kept is not one a person could give', async () => {
    const { keys, stores } = editor();
    const a = await keys.add('anthropic', ANTHROPIC_ADDRESS, KEY_A);
    stores.secrets.set(`icode.connectionLabel.${a.id}`, 'two\nlines');
    stores.secrets.set(`icode.connectionModel.${a.id}`, 'm'.repeat(201));

    expect(await keys.list()).toEqual([a]);
  });
});

describe('the keys of an earlier version', () => {
  const OLD_A = 'icode.apiKey.anthropic';
  const OLD_O = 'icode.apiKey.openai-compatible';

  it('are offered with an address only for the provider the settings name, and are used for nothing', async () => {
    const { keys, stores, old } = editor();
    stores.secrets.set(OLD_A, KEY_A);
    stores.secrets.set(OLD_O, KEY_B);
    Object.assign(old, { provider: 'openai-compatible', baseUrl: 'https://models.example/v1/' });

    expect(await keys.oldKeys()).toEqual([
      { provider: 'anthropic' },
      { provider: 'openai-compatible', suggested: 'https://models.example/v1' },
    ]);
    expect(await keys.list()).toEqual([]);
    expect(await keys.inUse()).toBeUndefined();
  });

  it('are offered without an address when the one in the settings is not one a key may go to', async () => {
    const { keys, stores, old } = editor();
    stores.secrets.set(OLD_O, KEY_B);
    Object.assign(old, { provider: 'openai-compatible', baseUrl: 'http://192.168.1.20/v1' });

    expect(await keys.oldKeys()).toEqual([{ provider: 'openai-compatible' }]);
  });

  it('become saved keys at the address the person says, with the model only when it was for that address', async () => {
    const { keys, stores, old } = editor();
    stores.secrets.set(OLD_A, KEY_A);
    stores.secrets.set(OLD_O, KEY_B);
    Object.assign(old, { provider: 'anthropic', model: 'model-a' });

    const a = await keys.keepOldKey('anthropic', ANTHROPIC_ADDRESS);
    const o = await keys.keepOldKey('openai-compatible', OPENAI_ADDRESS);

    expect(a).toMatchObject({ label: 'Anthropic', model: 'model-a', address: ANTHROPIC_ADDRESS });
    expect(o).toMatchObject({ label: 'OpenAI', address: OPENAI_ADDRESS });
    expect(o.model).toBeUndefined();
    expect(stores.secrets.has(OLD_A)).toBe(false);
    expect(stores.secrets.has(OLD_O)).toBe(false);
    expect(await keys.oldKeys()).toEqual([]);
  });

  it('stay as they were when the new record could not be written', async () => {
    const { keys, stores, fail } = editor();
    stores.secrets.set(OLD_A, KEY_A);
    fail.store = true;

    await expect(keys.keepOldKey('anthropic', ANTHROPIC_ADDRESS)).rejects.toThrow();

    expect(stores.secrets.get(OLD_A)).toBe(KEY_A);
    expect(await keys.list()).toEqual([]);
  });

  it('are carried over without a question when they say themselves whose they are, and only then', async () => {
    const { keys, stores, old } = editor();
    // A key of Anthropic, a key no company is known by, and settings that name another address.
    stores.secrets.set(OLD_A, KEY_A);
    stores.secrets.set(OLD_O, 'sk-plain-test');
    old.provider = 'anthropic';
    old.baseUrl = 'https://gateway.example/v1';
    old.model = 'model-a';

    const kept = await keys.keepRecognisedOldKeys();

    // To the company itself, whatever the settings name, and without their model.
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ provider: 'anthropic', address: ANTHROPIC_ADDRESS });
    expect(kept[0]?.model).toBeUndefined();
    expect(stores.secrets.has(OLD_A)).toBe(false);
    // The other one stays for the person to place, and nothing is in use by itself.
    expect((await keys.oldKeys()).map((one) => one.provider)).toEqual(['openai-compatible']);
    expect(await keys.inUse()).toBeUndefined();
    expect(await keys.keepRecognisedOldKeys()).toEqual([]);
  });

  it('are carried over to the address of a provider known by the beginning of its keys', async () => {
    const { keys, stores, old } = editor();
    stores.secrets.set(OLD_O, 'gsk_test');
    old.provider = 'openai-compatible';
    old.baseUrl = 'https://gateway.example/v1';

    const kept = await keys.keepRecognisedOldKeys();

    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      provider: 'openai-compatible',
      address: 'https://api.groq.com/openai/v1',
      label: 'Groq',
    });
    expect(stores.secrets.has(OLD_O)).toBe(false);
  });

  it('are not carried over when a key of one company is kept for the other provider', async () => {
    const { keys, stores } = editor();
    stores.secrets.set(OLD_O, KEY_A);

    expect(await keys.keepRecognisedOldKeys()).toEqual([]);
    expect(stores.secrets.get(OLD_O)).toBe(KEY_A);
  });

  it('are removed only when the person says so', async () => {
    const { keys, stores } = editor();
    stores.secrets.set(OLD_A, KEY_A);

    await keys.removeOldKey('anthropic');

    expect(stores.secrets.size).toBe(0);
  });
});

describe('keys found in the environment', () => {
  it('are offered with where they go, and never as part of a key, until one is used', async () => {
    const { keys, environment } = editor();
    environment.GROQ_API_KEY = 'gsk_test';
    environment.OPENAI_API_KEY = '';
    environment.PATH = 'not a key';

    expect(await keys.found()).toEqual([
      {
        variable: 'GROQ_API_KEY',
        provider: 'openai-compatible',
        address: 'https://api.groq.com/openai/v1',
        label: 'Groq',
      },
    ]);
    expect(await keys.list()).toEqual([]);

    const linked = await keys.link('GROQ_API_KEY');

    expect(linked).toMatchObject({ label: 'Groq', from: 'GROQ_API_KEY' });
    expect(await keys.found()).toEqual([]);
    // Used again, the same record comes back.
    expect((await keys.link('GROQ_API_KEY')).id).toBe(linked.id);
    expect(await keys.list()).toHaveLength(1);
  });

  it('keep no copy of the key: it is read each time, and the record stops when the key goes elsewhere', async () => {
    const { keys, stores, environment } = editor();
    environment.ANTHROPIC_API_KEY = KEY_A;
    const linked = await keys.link('ANTHROPIC_API_KEY');
    await keys.use(linked.id);

    expect([...stores.secrets.values()].some((text) => text.includes(KEY_A))).toBe(false);
    expect((await keys.inUse())?.connection).toMatchObject({
      address: ANTHROPIC_ADDRESS,
      key: KEY_A,
      from: 'ANTHROPIC_API_KEY',
    });

    // A new key of the same company is followed.
    const next = ['sk', 'ant', 'api03', 'next'].join('-');
    environment.ANTHROPIC_API_KEY = next;
    expect((await keys.inUse())?.connection.key).toBe(next);

    // Another address for it, and the record is used for nothing, but listed with why.
    environment.ANTHROPIC_BASE_URL = 'https://gateway.example';
    expect(await keys.inUse()).toBeUndefined();
    expect(await keys.shown()).toEqual([]);
    expect(await keys.list()).toMatchObject([
      { id: linked.id, waiting: 'ANTHROPIC_API_KEY now goes to gateway.example.' },
    ]);
    // The key at the new address is offered anew, saying which variable moved it.
    expect(await keys.found()).toMatchObject([
      {
        variable: 'ANTHROPIC_API_KEY',
        address: 'https://gateway.example',
        base: 'ANTHROPIC_BASE_URL',
      },
    ]);
    // Taken there, it replaces the record that waits.
    const moved = await keys.link('ANTHROPIC_API_KEY', 'gateway.example');
    expect((await keys.list()).map((one) => one.id)).toEqual([moved.id]);

    environment.ANTHROPIC_API_KEY = undefined;
    expect(await keys.list()).toMatchObject([{ waiting: 'ANTHROPIC_API_KEY is not set.' }]);
    await keys.remove(moved.id);
    expect(await keys.list()).toEqual([]);
  });

  it('are linked only for the host that was shown', async () => {
    const { keys, environment } = editor();
    environment.OPENAI_API_KEY = KEY_B;
    environment.OPENAI_BASE_URL = 'https://gateway.example/v1';

    await expect(keys.link('OPENAI_API_KEY', 'api.openai.com')).rejects.toThrow();
    expect(await keys.list()).toEqual([]);
    expect(await keys.link('OPENAI_API_KEY', 'gateway.example')).toMatchObject({
      address: 'https://gateway.example/v1',
    });
  });

  it('keep the name, tick and model of the person while the variable gives the same place', async () => {
    const { keys, environment } = editor();
    environment.GROQ_API_KEY = 'gsk_test';
    const linked = await keys.link('GROQ_API_KEY');

    await keys.rename(linked.id, 'Groq, lab');
    await keys.keepModel(linked.id, 'model-x');
    await keys.show(linked.id, false);

    expect(await keys.list()).toMatchObject([
      { label: 'Groq, lab', model: 'model-x', hidden: true, from: 'GROQ_API_KEY' },
    ]);
  });

  it('offer GOOGLE_API_KEY and GEMINI_API_KEY both when they hold different keys', async () => {
    const { keys, environment } = editor();
    environment.GOOGLE_API_KEY = 'AIzaone';
    environment.GEMINI_API_KEY = 'AIzatwo';

    expect((await keys.found()).map((one) => one.variable)).toEqual([
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
    ]);
  });

  it('says why a variable is not offered, without any part of what it holds', async () => {
    const { keys, environment } = editor();
    environment.OPENAI_API_KEY = KEY_B;
    environment.OPENAI_BASE_URL = 'http://lab-server.example:8000/v1';
    environment.GROQ_API_KEY = KEY_A;
    environment.XAI_API_KEY = 'two words';

    const found = await keys.found();

    expect(found).toEqual([
      {
        variable: 'OPENAI_API_KEY',
        problem: 'OPENAI_BASE_URL is not an address a key may be sent to.',
      },
      { variable: 'GROQ_API_KEY', problem: 'GROQ_API_KEY holds a key of another provider.' },
      { variable: 'XAI_API_KEY', problem: 'XAI_API_KEY does not hold a key iCode can use.' },
    ]);
    await expect(keys.link('GROQ_API_KEY')).rejects.toThrow();
    await expect(keys.link('PATH')).rejects.toThrow();
    expect(await keys.list()).toEqual([]);
  });

  it('follow the address the provider library is told to use, and leave out a key that is saved already', async () => {
    const { keys, environment } = editor();
    environment.OPENAI_API_KEY = 'local-test';
    environment.OPENAI_BASE_URL = 'http://localhost:8000/v1/';
    environment.GEMINI_API_KEY = 'AIzatest';
    environment.GOOGLE_API_KEY = 'AIzatest';
    await keys.add('openai-compatible', 'http://localhost:8000/v1', 'local-test');

    // Saved by hand already, and the same key under two names is offered once.
    expect(await keys.found()).toEqual([
      {
        variable: 'GOOGLE_API_KEY',
        provider: 'openai-compatible',
        address: 'https://generativelanguage.googleapis.com/v1beta/openai',
        label: 'Google Gemini',
      },
    ]);
  });

  it('are records that hold nothing else than a variable iCode looks in', async () => {
    const { keys, stores, environment } = editor();
    environment.PATH = 'sk-plain-test';
    for (const from of ['__proto__', 'toString']) {
      stores.secrets.set(
        `icode.connection.id-${String(from.length)}-00000000`,
        JSON.stringify({
          v: 1,
          id: `id-${String(from.length)}-00000000`,
          provider: 'openai-compatible',
          address: OPENAI_ADDRESS,
          from,
        }),
      );
    }
    stores.secrets.set(
      'icode.connection.id-path-00000000',
      JSON.stringify({
        v: 1,
        id: 'id-path-00000000',
        provider: 'openai-compatible',
        address: OPENAI_ADDRESS,
        from: 'PATH',
      }),
    );
    stores.secrets.set(
      'icode.connection.id-both-00000000',
      JSON.stringify({
        v: 1,
        id: 'id-both-00000000',
        provider: 'openai-compatible',
        address: OPENAI_ADDRESS,
        key: KEY_B,
        from: 'OPENAI_API_KEY',
      }),
    );

    expect(await keys.list()).toEqual([]);
  });
});

describe('a model server on this computer', () => {
  it('is saved without a key, and sent a word in place of one', async () => {
    const { keys, stores } = editor();

    const saved = await keys.addLocal('http://127.0.0.1:11434/v1/', 'Ollama');
    await keys.use(saved.id);

    expect(saved).toMatchObject({
      label: 'Ollama',
      keyless: true,
      address: 'http://127.0.0.1:11434/v1',
    });
    expect((await keys.inUse())?.connection).toMatchObject({
      address: 'http://127.0.0.1:11434/v1',
      key: 'no-key',
      keyless: true,
    });
    // Saved again, the same record comes back.
    expect((await keys.addLocal('http://127.0.0.1:11434/v1', 'Ollama')).id).toBe(saved.id);
    expect(
      [...stores.secrets.keys()].filter((name) => name.startsWith('icode.connection.id')),
    ).toHaveLength(1);
  });

  it('is only ever an address on this computer, also in a record written by hand', async () => {
    const { keys, stores } = editor();

    await expect(keys.addLocal('https://models.example/v1', 'Elsewhere')).rejects.toThrow();
    for (const [id, record] of [
      ['id-far-00000000', { address: 'https://models.example/v1' }],
      ['id-ant-00000000', { address: 'http://127.0.0.1:8000', provider: 'anthropic' }],
      ['id-key-00000000', { address: 'http://127.0.0.1:8000/v1', key: KEY_B }],
    ] as const) {
      stores.secrets.set(
        `icode.connection.${id}`,
        JSON.stringify({ v: 1, id, provider: 'openai-compatible', keyless: true, ...record }),
      );
    }

    expect(await keys.list()).toEqual([]);
  });
});
