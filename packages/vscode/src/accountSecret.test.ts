import { afterEach, describe, expect, it, vi } from 'vitest';
import { keptSecret } from './accountSecret';

const FORMAT = 'openai-compatible';

/** A secret storage in memory. `wait` holds each answer back, and `fails` refuses reads. */
function storage(wait: () => Promise<void> = () => Promise.resolve()) {
  const kept = new Map<string, string>();
  const state = { fails: false, asked: 0 };
  return {
    kept,
    state,
    get: async (name: string) => {
      state.asked += 1;
      await wait();
      if (state.fails) {
        throw new Error('no secret storage');
      }
      return kept.get(name);
    },
    store: async (name: string, value: string) => {
      await wait();
      kept.set(name, value);
    },
  };
}
const never = (): Promise<never> => new Promise(() => undefined);

describe('the secret accounts are named with', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is made once, also for two chats that ask at once, and is the same after a restart', async () => {
    const secrets = storage();
    const secret = keptSecret(secrets);

    const [one, two] = await Promise.all([secret(FORMAT), secret(FORMAT)]);

    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(two).toBe(one);
    expect(await keptSecret(secrets)(FORMAT)).toBe(one);
    expect(await keptSecret(storage())(FORMAT)).not.toBe(one);
  });

  it('is the same in two windows that each made one, from their next question on', async () => {
    const secrets = storage(() => new Promise((resolve) => setTimeout(resolve, Math.random() * 5)));
    const windows = [keptSecret(secrets), keptSecret(secrets)];
    await Promise.all(windows.map((secret) => secret(FORMAT)));

    const [one, two] = await Promise.all(windows.map((secret) => secret(FORMAT)));

    expect(two).toBe(one);
    expect([...secrets.kept.values()]).toEqual([one]);
  });

  it('counts as the other window stored it, when that came last', async () => {
    const secrets = storage();
    const store = async (name: string, value: string): Promise<void> => {
      await secrets.store(name, value);
      await secrets.store(name, 'of-the-other-window');
    };

    expect(await keptSecret({ get: secrets.get, store })(FORMAT)).toBe('of-the-other-window');
  });

  it('stays the last one while a read fails, and is nothing when none was read yet', async () => {
    const secrets = storage();
    const secret = keptSecret(secrets);
    const one = await secret(FORMAT);
    secrets.state.fails = true;

    expect(await secret(FORMAT)).toBe(one);
    expect(await keptSecret(secrets)(FORMAT)).toBeUndefined();
  });

  it.each([
    ['a read', { get: never, store: never }],
    ['a write', { get: () => Promise.resolve(undefined), store: never }],
  ])('holds no message up when %s of the storage never ends', async (_name, secrets) => {
    vi.useFakeTimers();
    const get = vi.fn(secrets.get);
    const secret = keptSecret({ get, store: secrets.store });
    const ended = vi.fn();

    void secret(FORMAT).then(ended);
    await vi.advanceTimersByTimeAsync(1500);
    expect(ended).toHaveBeenCalledOnce();

    // The next message asks anew.
    void secret(FORMAT).then(ended);
    await vi.advanceTimersByTimeAsync(1500);
    expect(ended).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('is not read for a provider whose chats name no account', async () => {
    const secrets = storage();

    expect(await keptSecret(secrets)('anthropic')).toBeUndefined();
    expect(secrets.state.asked).toBe(0);
  });
});
