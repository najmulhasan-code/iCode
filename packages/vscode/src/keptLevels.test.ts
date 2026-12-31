import { describe, expect, it } from 'vitest';
import { KeptLevels } from './keptLevels';

function storage() {
  const held = new Map<string, unknown>();
  return {
    held,
    get: (name: string) => held.get(name),
    update: (name: string, value: unknown) => {
      if (value === undefined) {
        held.delete(name);
      } else {
        held.set(name, value);
      }
      return Promise.resolve();
    },
  };
}

describe('the level kept for a model', () => {
  it('is of that model at that address alone, and the default keeps nothing', async () => {
    const kept = storage();
    const levels = new KeptLevels(kept);

    await levels.keep('https://one.example/team', 'model-a', 'xhigh');

    expect(new KeptLevels(kept).of('https://one.example/team', 'model-a')).toBe('xhigh');
    expect(levels.of('https://one.example/team', 'model-b')).toBeUndefined();
    expect(levels.of('https://two.example', 'model-a')).toBeUndefined();
    // The address can hold a name, so it is not written out.
    expect([...kept.held.keys()].join()).not.toContain('team');

    await levels.keep('https://one.example/team', 'model-a', undefined);
    expect(kept.held.size).toBe(0);
  });

  it('is nothing when what was kept is no level', () => {
    expect(new KeptLevels({ ...storage(), get: () => 'most' }).of('a', 'b')).toBeUndefined();
  });
});
