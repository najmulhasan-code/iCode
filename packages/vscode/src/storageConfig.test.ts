import { describe, expect, it } from 'vitest';
import { storageConfig } from './storageConfig';

describe('the storage the core is given', () => {
  it('names the set of open folders by a hash of 64 hexadecimal digits', () => {
    const given = storageConfig('/storage', ['/work/one', '/work/two']);

    expect(given.root).toBe('/storage');
    expect(given.workspace).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same name to the same folders in another order, and another name to others', () => {
    const one = storageConfig('/storage', ['/work/one', '/work/two']).workspace;

    expect(storageConfig('/storage', ['/work/two', '/work/one']).workspace).toBe(one);
    expect(storageConfig('/storage', ['/work/one']).workspace).not.toBe(one);
    // Two folders are not one folder whose name is both of them.
    expect(storageConfig('/storage', ['/work/one,/work/two']).workspace).not.toBe(one);
  });
});
