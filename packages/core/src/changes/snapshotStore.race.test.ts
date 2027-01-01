import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SnapshotStore } from './snapshotStore.js';

// What the person saves while a change is being taken back. The real git
// program works here; removing a file is made to call the test first.

const hook = vi.hoisted(() => ({ beforeUnlink: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    unlink: (path: string) => {
      hook.beforeUnlink?.();
      hook.beforeUnlink = undefined;
      return real.unlink(path);
    },
  };
});

const base = mkdtempSync(join(tmpdir(), 'icode-race-'));
afterAll(async () => {
  // Without holding up the process: a folder of Windows is free once the last program in it has ended.
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('taking a change back, path by path', { timeout: 60_000 }, () => {
  it('leaves a file the person saved while an earlier path was worked on', async () => {
    const folder = join(base, 'work');
    mkdirSync(folder);
    writeFileSync(join(folder, 'b.txt'), 'two\n');
    writeFileSync(join(folder, 'c.txt'), 'three\n');
    const store = await SnapshotStore.open(join(base, 'store'), folder);
    if (store === undefined) {
      throw new Error('the git program is needed for this test');
    }
    const before = await store.take();
    writeFileSync(join(folder, 'a.txt'), 'made\n');
    writeFileSync(join(folder, 'b.txt'), 'TWO\n');
    writeFileSync(join(folder, 'c.txt'), 'THREE\n');
    const after = await store.take();
    // The person saves b at the moment a, the path before it, is removed.
    hook.beforeUnlink = () => {
      writeFileSync(join(folder, 'b.txt'), 'the person wrote this\n');
    };

    const done = await store.restore(before, after);

    expect(done).toEqual([
      { path: 'a.txt', state: 'removed' },
      { path: 'b.txt', state: 'left', why: 'it was changed since' },
      { path: 'c.txt', state: 'restored' },
    ]);
    expect(readFileSync(join(folder, 'b.txt'), 'utf8')).toBe('the person wrote this\n');
    expect(readFileSync(join(folder, 'c.txt'), 'utf8')).toBe('three\n');
  });

  it('writes nothing through a link that took the place of a folder while an earlier path was worked on', async () => {
    const folder = join(base, 'work2');
    const outside = join(base, 'outside2');
    mkdirSync(join(folder, 'dir'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(folder, 'dir', 'b.txt'), 'two\n');
    const store = await SnapshotStore.open(join(base, 'store2'), folder);
    if (store === undefined) {
      throw new Error('the git program is needed for this test');
    }
    const before = await store.take();
    writeFileSync(join(folder, 'a.txt'), 'made\n');
    rmSync(join(folder, 'dir'), { recursive: true });
    const after = await store.take();
    // While a, the path before it, is removed, a link appears where the folder was.
    hook.beforeUnlink = () => {
      symlinkSync(outside, join(folder, 'dir'), 'junction');
    };

    const done = await store.restore(before, after);

    expect(done).toEqual([
      { path: 'a.txt', state: 'removed' },
      { path: 'dir/b.txt', state: 'left', why: 'a link or a file stands where a folder was' },
    ]);
    expect(existsSync(join(outside, 'b.txt'))).toBe(false);
  });
});
