import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { storageConfig } from './storageConfig';

describe('the storage the core is given', () => {
  const asGiven = (folder: string) => Promise.resolve(folder);
  const onDisk = (fsPath: string) => ({ scheme: 'file', fsPath });

  it('is a folder in the home folder of the person, or the one that is set', async () => {
    const inHome = { root: join('/at-home', '.icode'), folders: ['/work/one'] };

    expect(await storageConfig(undefined, '/at-home', [onDisk('/work/one')], asGiven)).toEqual(
      inHome,
    );
    expect(await storageConfig('', '/at-home', [onDisk('/work/one')], asGiven)).toEqual(inHome);
    expect(
      await storageConfig('/elsewhere', '/at-home', [onDisk('/work/one')], asGiven),
    ).toMatchObject({ root: '/elsewhere' });
  });

  it('is there for a window with no folder open, and names no folder', async () => {
    expect(await storageConfig('/icode', '/home', [], asGiven)).toEqual({
      root: '/icode',
      folders: [],
    });
  });

  it('is none when folders are open and not one is on this disk', async () => {
    const elsewhere = { scheme: 'vscode-vfs', fsPath: '/team/site' };

    expect(await storageConfig('/icode', '/home', [elsewhere], asGiven)).toBeUndefined();
    expect(
      await storageConfig('/icode', '/home', [elsewhere, onDisk('/work/one')], asGiven),
    ).toMatchObject({ folders: ['/work/one'] });
  });

  it('names each folder as the disk spells it, and as it was given when the disk does not say', async () => {
    const spelled = (folder: string): Promise<string> =>
      folder === '/work/gone' ? Promise.reject(new Error('gone')) : Promise.resolve('/work/Site');

    expect(
      await storageConfig('/icode', '/home', [onDisk('/work/site'), onDisk('/work/gone')], spelled),
    ).toMatchObject({ folders: ['/work/Site', '/work/gone'] });
  });
});
