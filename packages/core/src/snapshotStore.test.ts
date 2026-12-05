import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SnapshotStore } from './snapshotStore.js';

// The real git program works here, on folders of the test.

const base = mkdtempSync(join(tmpdir(), 'icode-snap-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

// Each call of the git program takes a while, most of all on Windows.
const SLOW = { timeout: 60_000 };

let made = 0;
/** A folder with files, and a store for it beside it. */
async function setup(files: Record<string, string | Buffer> = {}, maxNewFileBytes?: number) {
  made += 1;
  const folder = join(base, `work${String(made)}`);
  const storeAt = join(base, `store${String(made)}`);
  mkdirSync(folder);
  const write = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  };
  for (const [path, content] of Object.entries(files)) {
    write(path, content);
  }
  const store = await SnapshotStore.open(
    storeAt,
    folder,
    maxNewFileBytes === undefined ? {} : { maxNewFileBytes },
  );
  if (store === undefined) {
    throw new Error('the git program is needed for these tests');
  }
  const read = (path: string): string => readFileSync(join(folder, path), 'utf8');
  const has = (path: string): boolean => existsSync(join(folder, path));
  const remove = (path: string): void => {
    rmSync(join(folder, path), { recursive: true });
  };
  return { folder, storeAt, store, write, read, has, remove };
}

const byPath = <T extends { path: string }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => (a.path < b.path ? -1 : 1));

describe('a snapshot of a folder', SLOW, () => {
  it('tells what changed since another: files that were changed, made and removed', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'src/b.txt': 'two\n', 'gone.txt': 'x\n' });
    const before = await work.store.take();

    work.write('a.txt', 'ONE\n');
    work.write('src/new.txt', 'new\n');
    work.remove('gone.txt');
    const after = await work.store.take();

    expect(byPath(await work.store.changed(before.id, after.id))).toEqual([
      { path: 'a.txt', kind: 'modified' },
      { path: 'gone.txt', kind: 'removed' },
      { path: 'src/new.txt', kind: 'added' },
    ]);
    expect(await work.store.changed(after.id, after.id)).toEqual([]);
  });

  it('is the same for a folder that did not change', async () => {
    const work = await setup({ 'a.txt': 'one\n' });

    expect((await work.store.take()).id).toBe((await work.store.take()).id);
  });

  it('leaves out what the folder ignores', async () => {
    const work = await setup({ '.gitignore': 'out/\n.env\n', 'a.txt': 'one\n' });
    const before = await work.store.take();

    work.write('out/big.js', 'built\n');
    work.write('.env', 'KEY=secret\n');
    const after = await work.store.take();

    expect(await work.store.changed(before.id, after.id)).toEqual([]);
  });

  it('leaves out a new file above the size it takes, and says which', async () => {
    const work = await setup({ 'a.txt': 'one\n' }, 100);
    const before = await work.store.take();

    work.write('large.bin', Buffer.alloc(101, 1));
    work.write('small.bin', Buffer.alloc(100, 1));
    const after = await work.store.take();

    expect(after.tooLarge).toEqual(['large.bin']);
    expect(await work.store.changed(before.id, after.id)).toEqual([
      { path: 'small.bin', kind: 'added' },
    ]);
    // It stays left out, and stays where it is when the change is taken back.
    expect(await work.store.restore(before.id, after.id)).toEqual([
      { path: 'small.bin', state: 'removed' },
    ]);
    expect(work.has('large.bin')).toBe(true);
  });

  it('leaves out a repository inside the folder, also one without a commit', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'inner/x.txt': 'x\n' });
    execFileSync('git', ['init', '-q'], { cwd: join(work.folder, 'inner') });

    const before = await work.store.take();
    work.write('inner/x.txt', 'changed\n');
    work.write('a.txt', 'ONE\n');
    const after = await work.store.take();

    expect(await work.store.changed(before.id, after.id)).toEqual([
      { path: 'a.txt', kind: 'modified' },
    ]);
  });

  it('takes names with spaces, other letters and a leading dash', async () => {
    const names = ['with space.txt', 'café/ü.txt', '-rf', '*.txt'];
    const usable = process.platform === 'win32' ? names.filter((one) => one !== '*.txt') : names;
    const work = await setup({ 'a.txt': 'one\n' });
    const before = await work.store.take();

    for (const name of usable) {
      work.write(name, 'x\n');
    }
    const after = await work.store.take();

    expect(byPath(await work.store.changed(before.id, after.id)).map((one) => one.path)).toEqual(
      [...usable].sort(),
    );
    await work.store.restore(before.id, after.id);
    expect(usable.filter((name) => work.has(name))).toEqual([]);
    expect(work.read('a.txt')).toBe('one\n');
  });
});

describe('taking back what happened between two snapshots', SLOW, () => {
  it('puts back what was changed and removed, and takes away what was made', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'src/b.txt': 'two\n', 'keep.txt': 'same\n' });
    const before = await work.store.take();
    work.write('a.txt', 'ONE\n');
    work.remove('src/b.txt');
    work.write('new/deep/c.txt', 'new\n');
    const after = await work.store.take();

    const done = await work.store.restore(before.id, after.id);

    expect(byPath(done)).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'new/deep/c.txt', state: 'removed' },
      { path: 'src/b.txt', state: 'restored' },
    ]);
    expect(work.read('a.txt')).toBe('one\n');
    expect(work.read('src/b.txt')).toBe('two\n');
    expect(work.has('new/deep/c.txt')).toBe(false);
    expect(work.read('keep.txt')).toBe('same\n');
    // The folder is as it was: a snapshot of it now is the one from before.
    expect((await work.store.take()).id).toBe(before.id);
  });

  it('puts every byte back as it was, whatever the folder says of line ends', async () => {
    const mixed = Buffer.from('one\r\ntwo\nthree\r\né\0\xff', 'latin1');
    const work = await setup({
      '.gitattributes': '* text=auto eol=lf\n*.bin filter=lfs\n',
      'mixed.txt': mixed,
      'data.bin': Buffer.from([0, 1, 2, 13, 10, 255]),
    });
    const before = await work.store.take();
    work.write('mixed.txt', 'all new\n');
    work.write('data.bin', 'all new\n');
    const after = await work.store.take();

    await work.store.restore(before.id, after.id);

    expect(readFileSync(join(work.folder, 'mixed.txt')).equals(mixed)).toBe(true);
    expect(
      readFileSync(join(work.folder, 'data.bin')).equals(Buffer.from([0, 1, 2, 13, 10, 255])),
    ).toBe(true);
  });

  it('leaves a path that was changed since, and says so', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    const before = await work.store.take();
    work.write('a.txt', 'ONE\n');
    work.write('b.txt', 'TWO\n');
    work.write('c.txt', 'made\n');
    work.write('d.txt', 'made\n');
    const after = await work.store.take();
    // The person goes on working in two of them.
    work.write('a.txt', 'the person wrote this\n');
    work.write('c.txt', 'and this\n');

    const done = await work.store.restore(before.id, after.id);

    expect(byPath(done)).toEqual([
      { path: 'a.txt', state: 'left', why: 'it was changed since' },
      { path: 'b.txt', state: 'restored' },
      { path: 'c.txt', state: 'left', why: 'it was changed since' },
      { path: 'd.txt', state: 'removed' },
    ]);
    expect(work.read('a.txt')).toBe('the person wrote this\n');
    expect(work.read('c.txt')).toBe('and this\n');
    expect(work.read('b.txt')).toBe('two\n');
  });

  it('leaves a file that was made by the change and removed since', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const before = await work.store.take();
    work.write('c.txt', 'made\n');
    const after = await work.store.take();
    work.remove('c.txt');

    expect(await work.store.restore(before.id, after.id)).toEqual([
      { path: 'c.txt', state: 'left', why: 'it was changed since' },
    ]);
  });

  it('leaves a path its caller says to keep, with the reason given', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    const before = await work.store.take();
    work.write('a.txt', 'ONE\n');
    work.write('b.txt', 'TWO\n');
    const after = await work.store.take();

    const done = await work.store.restore(before.id, after.id, (path) =>
      path === 'a.txt' ? 'it has unsaved changes in the editor' : undefined,
    );

    expect(byPath(done)).toEqual([
      { path: 'a.txt', state: 'left', why: 'it has unsaved changes in the editor' },
      { path: 'b.txt', state: 'restored' },
    ]);
    expect(work.read('a.txt')).toBe('ONE\n');
  });

  it('can be taken back itself: the folder returns to the later snapshot', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const before = await work.store.take();
    work.write('a.txt', 'ONE\n');
    work.write('c.txt', 'made\n');
    const after = await work.store.take();
    await work.store.restore(before.id, after.id);

    await work.store.restore(after.id, before.id);

    expect(work.read('a.txt')).toBe('ONE\n');
    expect(work.read('c.txt')).toBe('made\n');
  });

  it('does nothing between two snapshots that are the same, and refuses what is no snapshot', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const { id } = await work.store.take();

    expect(await work.store.restore(id, id)).toEqual([]);
    await expect(work.store.restore('HEAD', id)).rejects.toThrow('that is no snapshot');
    await expect(work.store.changed(id, '--output=x')).rejects.toThrow('that is no snapshot');
  });
});

describe('the repository of the folder itself', SLOW, () => {
  it('is not touched by snapshots: its index, its files and what is staged stay as they are', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    const own = (...args: string[]): string =>
      execFileSync('git', args, { cwd: work.folder, encoding: 'utf8' });
    own('init', '-q');
    own('add', 'a.txt');
    const status = own('status', '--porcelain');
    const index = readFileSync(join(work.folder, '.git', 'index'));
    const inside = readdirSync(join(work.folder, '.git')).sort();

    const before = await work.store.take();
    work.write('b.txt', 'TWO\n');
    const after = await work.store.take();
    await work.store.restore(before.id, after.id);

    expect(own('status', '--porcelain')).toBe(status);
    expect(readFileSync(join(work.folder, '.git', 'index')).equals(index)).toBe(true);
    expect(readdirSync(join(work.folder, '.git')).sort()).toEqual(inside);
    // Nothing of the folder's own repository is in a snapshot.
    expect((await work.store.changed(before.id, after.id)).map((one) => one.path)).toEqual([
      'b.txt',
    ]);
  });

  it('keeps nothing of iCode inside the folder', async () => {
    const work = await setup({ 'a.txt': 'one\n' });

    await work.store.take();

    expect(readdirSync(work.folder)).toEqual(['a.txt']);
  });
});

describe('a machine without a usable git program', SLOW, () => {
  it('has no snapshot store, and nothing is thrown', async () => {
    const folder = join(base, 'nogit');
    mkdirSync(folder);

    expect(
      await SnapshotStore.open(join(base, 'nogit-store'), folder, { git: 'icode-no-such-git' }),
    ).toBeUndefined();
  });
});
