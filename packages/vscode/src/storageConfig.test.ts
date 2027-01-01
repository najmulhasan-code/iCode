import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { storageConfig } from './storageConfig';

describe('the storage the core is given', () => {
  const asGiven = (folder: string) => Promise.resolve(folder);

  it('is a folder in the home folder of the person, or the one that is set', async () => {
    const inHome = { root: join('/at-home', '.icode'), folders: ['/work/one'] };

    expect(await storageConfig(undefined, '/at-home', ['/work/one'], asGiven)).toEqual(inHome);
    expect(await storageConfig('', '/at-home', ['/work/one'], asGiven)).toEqual(inHome);
    expect((await storageConfig('/elsewhere', '/at-home', [], asGiven)).root).toBe('/elsewhere');
  });

  it('names each folder as the disk spells it, and as it was given when the disk does not say', async () => {
    const spelled = (folder: string): Promise<string> =>
      folder === '/work/gone' ? Promise.reject(new Error('gone')) : Promise.resolve('/work/Site');

    const { folders } = await storageConfig(
      '/icode',
      '/home',
      ['/work/site', '/work/gone'],
      spelled,
    );

    expect(folders).toEqual(['/work/Site', '/work/gone']);
  });
});
