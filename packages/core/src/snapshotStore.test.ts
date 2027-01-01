import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SNAPSHOT_LIMITS, SnapshotStore } from './snapshotStore.js';

// The real git program works here, on folders of the test.

const base = mkdtempSync(join(tmpdir(), 'icode-snap-'));
afterAll(async () => {
  // Without holding up the process: a folder of Windows is free once the last program in it has ended.
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

    expect(after.leftOut).toEqual(['large.bin']);
    expect(await work.store.changed(before.id, after.id)).toEqual([
      { path: 'small.bin', kind: 'added' },
    ]);
    // It stays left out, and stays where it is when the change is taken back.
    expect(await work.store.restore(before, after)).toEqual([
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
    await work.store.restore(before, after);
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

    const done = await work.store.restore(before, after);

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
    const mixed = Buffer.from('one\r\ntwo\nthree\r\n\u00e9\xff', 'latin1');
    const work = await setup({
      // Each of these would change the bytes of a file on its way in or out.
      '.gitattributes':
        '* text=auto eol=crlf\n*.bin filter=lfs\nwide.txt working-tree-encoding=UTF-16\n',
      'unix.txt': 'one\ntwo\n',
      'deep/down/unix.txt': 'one\ntwo\n',
      'wide.txt': Buffer.from('\ufeffwide\n', 'utf16le'),
      'mixed.txt': mixed,
      'data.bin': Buffer.from([0, 1, 2, 13, 10, 255]),
    });
    const before = await work.store.take();
    for (const name of ['mixed.txt', 'data.bin', 'unix.txt', 'deep/down/unix.txt', 'wide.txt']) {
      work.write(name, 'all new\n');
    }
    const after = await work.store.take();

    await work.store.restore(before, after);

    expect(work.read('unix.txt')).toBe('one\ntwo\n');
    expect(work.read('deep/down/unix.txt')).toBe('one\ntwo\n');
    expect(
      readFileSync(join(work.folder, 'wide.txt')).equals(Buffer.from('\ufeffwide\n', 'utf16le')),
    ).toBe(true);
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

    const done = await work.store.restore(before, after);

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

    expect(await work.store.restore(before, after)).toEqual([
      { path: 'c.txt', state: 'left', why: 'it already is as it was before' },
    ]);
  });

  it('leaves a path its caller says to keep, with the reason given', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    const before = await work.store.take();
    work.write('a.txt', 'ONE\n');
    work.write('b.txt', 'TWO\n');
    const after = await work.store.take();

    const done = await work.store.restore(before, after, (path) =>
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
    await work.store.restore(before, after);

    await work.store.restore(after, before);

    expect(work.read('a.txt')).toBe('ONE\n');
    expect(work.read('c.txt')).toBe('made\n');
  });

  it('does nothing between two snapshots that are the same, and refuses what is no snapshot', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const taken = await work.store.take();

    expect(await work.store.restore(taken, taken)).toEqual([]);
    await expect(work.store.restore({ ...taken, id: 'HEAD' }, taken)).rejects.toThrow(
      'that is no snapshot',
    );
    await expect(work.store.changed(taken.id, '--output=x')).rejects.toThrow('that is no snapshot');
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
    await work.store.restore(before, after);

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

  it('has none where git cannot start, in a store too deep for Windows, and nothing is thrown', async () => {
    const folder = join(base, 'deep');
    mkdirSync(folder);
    const store = join(base, 'a'.repeat(90), 'b'.repeat(90), 'c'.repeat(90));

    const opened = await SnapshotStore.open(store, folder);

    // Windows starts no program in a folder whose path is this long. Elsewhere the store works.
    expect(opened === undefined).toBe(process.platform === 'win32');
  });
});

describe('what the snapshot from before could not see', SLOW, () => {
  it('is never removed: a file that was too large then, and is small now', async () => {
    const work = await setup({ 'a.txt': 'one\n' }, 100);
    work.write('big.dat', Buffer.alloc(200, 1));
    const before = await work.store.take();
    work.write('big.dat', 'short now\n');
    const after = await work.store.take();

    expect(await work.store.restore(before, after)).toEqual([
      { path: 'big.dat', state: 'left', why: 'it was not part of what was kept from before' },
    ]);
    expect(work.read('big.dat')).toBe('short now\n');
  });

  it('is never removed: a file that was ignored then, and is not ignored now', async () => {
    const work = await setup({
      '.gitignore': '.env\nout/\n',
      '.env': 'KEY=1\n',
      'out/x.js': 'x\n',
    });
    const before = await work.store.take();
    work.write('.gitignore', '');
    const after = await work.store.take();

    const done = byPath(await work.store.restore(before, after));

    expect(done).toEqual([
      { path: '.env', state: 'left', why: 'it was not part of what was kept from before' },
      { path: '.gitignore', state: 'restored' },
      { path: 'out/x.js', state: 'left', why: 'it was not part of what was kept from before' },
    ]);
    expect(work.read('.env')).toBe('KEY=1\n');
    expect(work.read('out/x.js')).toBe('x\n');
  });

  it('is never removed or written over: an ignored file or folder that got another name', async () => {
    const work = await setup({
      '.gitignore': '.env\n.env.local\ndata/\n',
      '.env': 'KEY=1\n',
      '.env.local': 'KEY=2\n',
      'data/x.txt': 'x\n',
      'example.txt': 'KEY=\n',
    });
    const before = await work.store.take();
    // Changed as well as renamed: its content alone would not tell.
    work.write('.env', 'KEY=1\nMORE=1\n');
    const rename = (from: string, to: string): void => {
      renameSync(join(work.folder, from), join(work.folder, to));
    };
    rename('.env', 'settings.txt');
    rename('.env.local', 'example.txt');
    rename('data', 'moved');
    work.write('made.txt', 'new\n');
    const after = await work.store.take();

    const why = 'it was not part of what was kept from before';
    expect(byPath(await work.store.restore(before, after))).toEqual([
      { path: 'example.txt', state: 'left', why },
      { path: 'made.txt', state: 'removed' },
      { path: 'moved/x.txt', state: 'left', why },
      { path: 'settings.txt', state: 'left', why },
    ]);
    expect(work.read('settings.txt')).toBe('KEY=1\nMORE=1\n');
    expect(work.read('example.txt')).toBe('KEY=2\n');
    expect(work.read('moved/x.txt')).toBe('x\n');
  });

  it('is never removed: a file moved out of an ignored folder, and a renamed ordinary one is', async () => {
    const work = await setup({
      '.gitignore': 'data/\n',
      'data/x.csv': 'x\n',
      'data/y.csv': 'y\n',
      'a.txt': 'one\n',
    });
    const before = await work.store.take();
    renameSync(join(work.folder, 'data/x.csv'), join(work.folder, 'x.csv'));
    renameSync(join(work.folder, 'a.txt'), join(work.folder, 'b.txt'));
    const after = await work.store.take();

    expect(byPath(await work.store.restore(before, after))).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'b.txt', state: 'removed' },
      { path: 'x.csv', state: 'left', why: 'it was not part of what was kept from before' },
    ]);
    expect(work.read('x.csv')).toBe('x\n');
  });

  it('is never removed: an ignored file that took a name that was free for a moment', async () => {
    const work = await setup({ '.gitignore': '.env\n', '.env': 'KEY=1\n' });
    const before = await work.store.take();
    work.write('settings.txt', 'made for a moment\n');
    work.remove('settings.txt');
    renameSync(join(work.folder, '.env'), join(work.folder, 'settings.txt'));
    const after = await work.store.take();

    expect(await work.store.restore(before, after)).toMatchObject([
      { path: 'settings.txt', state: 'left' },
    ]);
    expect(work.read('settings.txt')).toBe('KEY=1\n');
  });

  it('is told from a renamed file whose old name is used again', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const before = await work.store.take();
    renameSync(join(work.folder, 'a.txt'), join(work.folder, 'c.txt'));
    work.write('a.txt', 'new\n');
    const after = await work.store.take();

    expect(byPath(await work.store.restore(before, after))).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'c.txt', state: 'removed' },
    ]);
  });

  it('is told from a file that is made again right after it was taken back', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    for (const text of ['first\n', 'second\n']) {
      const before = await work.store.take();
      work.write('new.txt', text);
      const after = await work.store.take();

      expect(await work.store.restore(before, after)).toEqual([
        { path: 'new.txt', state: 'removed' },
      ]);
    }
  });

  it('is told from a new file made after an ignored one was removed', async () => {
    const work = await setup({ '.gitignore': '*.log\n', 'old.log': 'x\n' });
    const before = await work.store.take();
    work.remove('old.log');
    work.write('new.txt', 'new\n');
    const after = await work.store.take();

    expect(await work.store.restore(before, after)).toEqual([
      { path: 'new.txt', state: 'removed' },
    ]);
  });

  it('is never removed: the files of a repository inside the folder that lost its repository', async () => {
    const work = await setup({ 'a.txt': 'one\n', 'inner/x.txt': 'x\n' });
    execFileSync('git', ['init', '-q'], { cwd: join(work.folder, 'inner') });
    const before = await work.store.take();
    work.remove('inner/.git');
    const after = await work.store.take();

    expect(await work.store.restore(before, after)).toEqual([
      { path: 'inner/x.txt', state: 'left', why: 'it was not part of what was kept from before' },
    ]);
    expect(work.read('inner/x.txt')).toBe('x\n');
  });
});

describe('what the person made where the change had removed something', SLOW, () => {
  /** A change that removes `gone`, after which the person does something. */
  async function removedThen(
    gone: string,
    then: (work: Awaited<ReturnType<typeof setup>>) => void,
  ) {
    const work = await setup({ 'a.txt': 'one\n', [gone]: 'old\n', '.gitignore': 'secret*\n' }, 100);
    const before = await work.store.take();
    work.remove(gone);
    const after = await work.store.take();
    then(work);
    return { work, done: await work.store.restore(before, after) };
  }

  it('is left when it is a file too large for a snapshot', async () => {
    const { work, done } = await removedThen('g.txt', (made) => {
      made.write('g.txt', Buffer.alloc(200, 2));
    });

    expect(done).toEqual([{ path: 'g.txt', state: 'left', why: 'it was changed since' }]);
    expect(readFileSync(join(work.folder, 'g.txt')).length).toBe(200);
  });

  it('is left when it is a folder of that name, with all it holds', async () => {
    const { work, done } = await removedThen('g', (made) => {
      made.write('g/mine1.txt', 'mine\n');
      made.write('g/sub/mine2.txt', 'mine\n');
    });

    expect(done).toEqual([{ path: 'g', state: 'left', why: 'it was changed since' }]);
    expect(work.read('g/mine1.txt')).toBe('mine\n');
    expect(work.read('g/sub/mine2.txt')).toBe('mine\n');
  });

  it('is left when it is a file where a folder was', async () => {
    const { work, done } = await removedThen('d/x.txt', (made) => {
      made.remove('d');
      made.write('d', 'a file now\n');
    });

    expect(done).toEqual([
      { path: 'd/x.txt', state: 'left', why: 'a link or a file stands where a folder was' },
    ]);
    expect(work.read('d')).toBe('a file now\n');
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
    'is left when it is a file of the same name in other case',
    async () => {
      const { work, done } = await removedThen('g.txt', (made) => {
        made.write('G.TXT', 'mine\n');
      });

      expect(done).toEqual([{ path: 'g.txt', state: 'left', why: 'it was changed since' }]);
      expect(work.read('G.TXT')).toBe('mine\n');
    },
  );
});

describe('a folder that is a link', SLOW, () => {
  it('is not followed: what it leads to is in no snapshot, and is never written or removed', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const outside = join(base, `outside${String(made)}`);
    mkdirSync(outside);
    writeFileSync(join(outside, 'o.txt'), 'outside\n');
    symlinkSync(outside, join(work.folder, 'link'), 'junction');

    const before = await work.store.take();
    writeFileSync(join(outside, 'o.txt'), 'changed outside\n');
    writeFileSync(join(outside, 'n.txt'), 'new outside\n');
    work.write('a.txt', 'ONE\n');
    const after = await work.store.take();

    // Where the git program sees through such a link, the folder is left out.
    // Elsewhere it records the link itself, and never what lies behind it.
    if (process.platform === 'win32') {
      expect(before.leftOut).toContain('link');
    }
    expect((await work.store.changed(before.id, after.id)).map((one) => one.path)).toEqual([
      'a.txt',
    ]);
    expect(await work.store.restore(before, after)).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(readFileSync(join(outside, 'o.txt'), 'utf8')).toBe('changed outside\n');
    expect(existsSync(join(outside, 'n.txt'))).toBe(true);
  });

  it('that replaced a real folder since keeps what the change would put back out of it', async () => {
    const work = await setup({ 'd/x.txt': 'old\n' });
    const outside = join(base, `outside${String(made)}b`);
    mkdirSync(outside);
    const before = await work.store.take();
    work.remove('d/x.txt');
    const after = await work.store.take();
    work.remove('d');
    symlinkSync(outside, join(work.folder, 'd'), 'junction');

    expect(await work.store.restore(before, after)).toEqual([
      { path: 'd/x.txt', state: 'left', why: 'a link or a file stands where a folder was' },
    ]);
    expect(existsSync(join(outside, 'x.txt'))).toBe(false);
  });
});

describe('a repository made inside the folder after its files were in a snapshot', SLOW, () => {
  it('keeps its files: they are not put back and not removed', async () => {
    const work = await setup({ 'inner/x.txt': 'x\n', 'a.txt': 'one\n' });
    const before = await work.store.take();
    execFileSync('git', ['init', '-q'], { cwd: join(work.folder, 'inner') });
    work.write('inner/x.txt', 'X\n');
    work.write('inner/y.txt', 'y\n');
    work.write('a.txt', 'ONE\n');
    const after = await work.store.take();

    const done = byPath(await work.store.restore(before, after));

    expect(done.find((one) => one.path === 'a.txt')).toEqual({ path: 'a.txt', state: 'restored' });
    for (const one of done.filter((each) => each.path.startsWith('inner/'))) {
      expect(one).toMatchObject({ state: 'left', why: 'it lies in another repository' });
    }
    expect(work.read('inner/x.txt')).toBe('X\n');
    expect(work.read('inner/y.txt')).toBe('y\n');
  });
});

describe('the store itself', SLOW, () => {
  it('is refused inside the folder it keeps', async () => {
    const work = await setup({ 'a.txt': 'one\n' });

    await expect(SnapshotStore.open(join(work.folder, '.icode'), work.folder)).rejects.toThrow(
      'a snapshot store lies outside the folder it keeps',
    );
    await expect(SnapshotStore.open(work.folder, work.folder)).rejects.toThrow();
  });

  it('is one, however often it is opened, so that its calls never run beside each other', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    const again = await SnapshotStore.open(work.storeAt, work.folder);

    expect(again).toBe(work.store);
    const taken = await Promise.all([
      work.store.take(),
      again?.take(),
      work.store.take(),
      again?.take(),
    ]);
    expect(new Set(taken.map((one) => one?.id)).size).toBe(1);
  });

  it('works again after a call that was ended left its lock behind', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    await work.store.take();
    const lock = join(work.storeAt, 'git', 'index.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - SNAPSHOT_LIMITS.gitTimeoutMs - 60_000);
    utimesSync(lock, old, old);
    work.write('a.txt', 'ONE\n');

    expect((await work.store.take()).id).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it('does not take away the lock of a call that may still be running', async () => {
    const work = await setup({ 'a.txt': 'one\n' });
    await work.store.take();
    const lock = join(work.storeAt, 'git', 'index.lock');
    writeFileSync(lock, '');
    work.write('a.txt', 'ONE\n');

    await expect(work.store.take()).rejects.toThrow();
    expect(existsSync(lock)).toBe(true);
  });
});
