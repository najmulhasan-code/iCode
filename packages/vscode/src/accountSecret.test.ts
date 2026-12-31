import { describe, expect, it } from 'vitest';
import { keptSecret } from './accountSecret';

describe('the secret accounts are named with', () => {
  const storage = () => {
    const kept = new Map<string, string>();
    return {
      kept,
      get: (name: string) => Promise.resolve(kept.get(name)),
      store: (name: string, value: string) => {
        kept.set(name, value);
        return Promise.resolve();
      },
    };
  };

  it('is made once, also for two chats that ask at once, and is the same after a restart', async () => {
    const secrets = storage();
    const secret = keptSecret(secrets);

    const [one, two] = await Promise.all([secret(), secret()]);

    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(two).toBe(one);
    expect(await keptSecret(secrets)()).toBe(one);
    expect(await keptSecret(storage())()).not.toBe(one);
  });

  it('is the same in two windows that each made one, from their next question on', async () => {
    const secrets = storage();
    const windows = [keptSecret(secrets), keptSecret(secrets)];
    await Promise.all(windows.map((secret) => secret()));

    const [one, two] = await Promise.all(windows.map((secret) => secret()));

    expect(two).toBe(one);
    expect([...secrets.kept.values()]).toEqual([one]);
  });

  it('is nothing where the storage does not work', async () => {
    const broken = () => Promise.reject(new Error('no secret storage'));

    expect(await keptSecret({ get: broken, store: broken })()).toBeUndefined();
  });
});
