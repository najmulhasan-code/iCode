import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SNAPSHOT_KEEPING, SnapshotStore, sweepStores } from './snapshotStore.js';

// What a store keeps is let go again. The real git program works here.

const base = mkdtempSync(join(tmpdir(), 'icode-keep-'));
afterAll(async () => {
  // Without holding up the process: a folder of Windows is free once the last program in it has ended.
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const SLOW = { timeout: 60_000 };
const DAY = 24 * 60 * 60 * 1000;
const MACHINE = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
const HELD = 'refs/icode/held/';

/** The number of a process that has ended. */
function endedPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

let made = 0;
async function setup() {
  made += 1;
  const folder = join(base, `work${String(made)}`);
  const storeAt = join(base, `store${String(made)}`);
  mkdirSync(folder);
  const store = await SnapshotStore.open(storeAt, folder);
  if (store === undefined) {
    throw new Error('the git program is needed for these tests');
  }
  const git = (args: string[], input?: string): string =>
    execFileSync('git', [`--git-dir=${join(storeAt, 'git')}`, ...args], {
      input,
      // As the store runs it: no settings of the person.
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: join(storeAt, 'config'),
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
      .toString('utf8')
      .trim();
  const has = (id: string): boolean => {
    try {
      git(['cat-file', '-e', id]);
      return true;
    } catch {
      return false;
    }
  };
  /** Content held by another engine, under a holder name, as only it holds it. */
  const heldBy = (name: string, content: string): string => {
    const blob = git(['hash-object', '-w', '--stdin'], content);
    const tree = git(['mktree'], `100644 blob ${blob}\tonly.txt\n`);
    // Written as the store writes its own.
    mkdirSync(join(storeAt, 'git', HELD, name), { recursive: true });
    writeFileSync(join(storeAt, 'git', HELD, name, tree), `${tree}\n`);
    return blob;
  };
  const holders = (): string[] =>
    git(['for-each-ref', '--format=%(refname)', HELD])
      .split('\n')
      .filter((line) => line !== '')
      .map((ref) => ref.slice(HELD.length).split('/')[0] ?? '')
      .filter((name, at, all) => all.indexOf(name) === at);
  return { folder, storeAt, store, git, has, heldBy, holders };
}

describe('what a store keeps is let go again', () => {
  it('keeps every snapshot this engine took', SLOW, async () => {
    const work = await setup();
    writeFileSync(join(work.folder, 'a.txt'), 'first\n');
    await work.store.take();
    writeFileSync(join(work.folder, 'a.txt'), 'second\n');
    await work.store.take();

    await work.store.tidy(Date.now() + 2 * DAY);

    expect(work.has(work.store.idOf(Buffer.from('first\n')))).toBe(true);
    expect(work.has(work.store.idOf(Buffer.from('second\n')))).toBe(true);
    expect(work.holders()).toHaveLength(1);
  });

  it(
    'removes what only an engine that has ended held, once older than the grace',
    SLOW,
    async () => {
      const work = await setup();
      await work.store.take();
      const name = `${MACHINE}-${String(endedPid())}-0123abcd`;
      const blob = work.heldBy(name, 'a secret of an ended engine\n');

      // Within the grace, the content stays though nobody holds it.
      await work.store.tidy(Date.now() + SNAPSHOT_KEEPING.graceMs / 2);
      expect(work.holders()).not.toContain(name);
      expect(work.has(blob)).toBe(true);

      await work.store.tidy(Date.now() + 2 * DAY);
      expect(work.has(blob)).toBe(false);
    },
  );

  it('keeps what an engine that runs holds', SLOW, async () => {
    const work = await setup();
    // The test process stands for another engine that runs on this machine.
    const name = `${MACHINE}-${String(process.pid)}-0123abcd`;
    const blob = work.heldBy(name, 'held by an engine that runs\n');

    await work.store.tidy(Date.now() + 2 * DAY);

    expect(work.holders()).toContain(name);
    expect(work.has(blob)).toBe(true);
  });

  it(
    'keeps what an engine on another machine holds, until it was idle for the stated time',
    SLOW,
    async () => {
      const work = await setup();
      const name = `aaaaaaaaaaaa-${String(endedPid())}-0123abcd`;
      const blob = work.heldBy(name, 'held on another machine\n');

      await work.store.tidy(Date.now() + 2 * DAY);
      expect(work.has(blob)).toBe(true);

      await work.store.tidy(Date.now() + SNAPSHOT_KEEPING.idleMs + 2 * DAY);
      expect(work.holders()).not.toContain(name);
      expect(work.has(blob)).toBe(false);
    },
  );

  it('lets go of a reference of another form', SLOW, async () => {
    const work = await setup();
    const blob = work.heldBy('not-a-holder', 'odd\n');

    await work.store.tidy(Date.now() + 2 * DAY);

    expect(work.holders()).not.toContain('not-a-holder');
    expect(work.has(blob)).toBe(false);
  });

  it(
    'keeps its own snapshots when it took none for long, and says it still runs',
    SLOW,
    async () => {
      const work = await setup();
      writeFileSync(join(work.folder, 'a.txt'), 'first\n');
      const first = await work.store.take();
      writeFileSync(join(work.folder, 'a.txt'), 'second\n');
      const second = await work.store.take();
      const old = new Date(Date.now() - SNAPSHOT_KEEPING.idleMs - DAY);
      const mine = join(work.storeAt, 'git', HELD, work.holders()[0] ?? '');
      for (const one of [join(work.storeAt, 'used'), mine]) {
        utimesSync(one, old, old);
      }

      await work.store.tidy(Date.now() + SNAPSHOT_KEEPING.idleMs + 2 * DAY);

      expect(work.holders()).toHaveLength(1);
      expect(work.has(work.store.idOf(Buffer.from('first\n')))).toBe(true);
      for (const one of [join(work.storeAt, 'used'), mine]) {
        expect(Date.now() - statSync(one).mtimeMs).toBeLessThan(DAY);
      }
      const back = await work.store.restore(first, second);
      expect(back.map(({ state }) => state)).toEqual(['restored']);
    },
  );

  it('keeps what the folder holds now, when no snapshot is held', SLOW, async () => {
    const work = await setup();
    writeFileSync(join(work.folder, 'a.txt'), 'now\n');
    await work.store.take();
    rmSync(join(work.storeAt, 'git', HELD), { recursive: true });

    await work.store.tidy(Date.now() + 2 * DAY);

    expect(work.has(work.store.idOf(Buffer.from('now\n')))).toBe(true);
    writeFileSync(join(work.folder, 'a.txt'), 'later\n');
    expect((await work.store.take()).id).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it(
    'lets go of a reference that names nothing, and still removes what nothing holds',
    SLOW,
    async () => {
      const work = await setup();
      await work.store.take();
      const name = `${MACHINE}-${String(process.pid)}-0123abcd`;
      mkdirSync(join(work.storeAt, 'git', HELD, name), { recursive: true });
      writeFileSync(join(work.storeAt, 'git', HELD, name, 'f'.repeat(40)), `${'f'.repeat(40)}\n`);
      writeFileSync(join(work.storeAt, 'git', HELD, name, 'e'.repeat(40)), '');
      const blob = work.heldBy(`${MACHINE}-${String(endedPid())}-0123abcd`, 'let go\n');

      await work.store.tidy(Date.now() + 2 * DAY);

      expect(existsSync(join(work.storeAt, 'git', HELD, name, 'f'.repeat(40)))).toBe(false);
      expect(existsSync(join(work.storeAt, 'git', HELD, name, 'e'.repeat(40)))).toBe(false);
      expect(work.has(blob)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')('is readable by this user only', SLOW, async () => {
    const work = await setup();
    expect(statSync(work.storeAt).mode & 0o777).toBe(0o700);
  });
});

describe('stores not used for long are removed', () => {
  const OLD = new Date(Date.now() - SNAPSHOT_KEEPING.idleMs - DAY);
  let roots = 0;
  /** A store as one left on the disk looks, last used at a time. */
  function leftStore(root: string, workspace: string, name: string, used?: Date): string {
    const store = join(root, workspace, name);
    mkdirSync(join(store, 'git', 'refs', 'icode', 'held'), { recursive: true });
    writeFileSync(join(store, 'used'), '');
    writeFileSync(join(store, 'git', 'index'), '');
    if (used !== undefined) {
      utimesSync(join(store, 'used'), used, used);
      utimesSync(join(store, 'git', 'index'), used, used);
      utimesSync(store, used, used);
    }
    return store;
  }
  const newRoot = (): string => {
    roots += 1;
    const root = join(base, `root${String(roots)}`);
    mkdirSync(root);
    return root;
  };
  const hex = (digit: string): string => digit.repeat(32);

  it('removes a store not used for the stated time, and its empty workspace', SLOW, async () => {
    const root = newRoot();
    leftStore(root, 'w1', hex('a'), OLD);

    expect(await sweepStores(root)).toBe(1);
    expect(existsSync(join(root, 'w1'))).toBe(false);
  });

  it('keeps a store used within the stated time', SLOW, async () => {
    const root = newRoot();
    const store = leftStore(root, 'w1', hex('a'));

    expect(await sweepStores(root)).toBe(0);
    expect(existsSync(store)).toBe(true);
  });

  it('keeps an old store that an engine that runs still holds', SLOW, async () => {
    const root = newRoot();
    const store = leftStore(root, 'w1', hex('a'), OLD);
    const holder = join(
      store,
      'git',
      'refs',
      'icode',
      'held',
      `${MACHINE}-${String(process.pid)}-0123abcd`,
    );
    // The holder took a snapshot lately.
    mkdirSync(holder);
    writeFileSync(join(holder, '0'.repeat(40)), `${'0'.repeat(40)}\n`);
    utimesSync(store, OLD, OLD);

    expect(await sweepStores(root)).toBe(0);
    expect(existsSync(store)).toBe(true);
  });

  it('removes an old store whose holder has ended', SLOW, async () => {
    const root = newRoot();
    const store = leftStore(root, 'w1', hex('a'), OLD);
    const holder = join(
      store,
      'git',
      'refs',
      'icode',
      'held',
      `${MACHINE}-${String(endedPid())}-0123abcd`,
    );
    mkdirSync(holder);
    writeFileSync(join(holder, '0'.repeat(40)), `${'0'.repeat(40)}\n`);
    utimesSync(store, OLD, OLD);

    expect(await sweepStores(root)).toBe(1);
  });

  it('keeps a store that is open in this engine', SLOW, async () => {
    const root = newRoot();
    const folder = join(base, `open${String(roots)}`);
    mkdirSync(folder);
    const store = join(root, 'w1', hex('b'));
    const opened = await SnapshotStore.open(store, folder);
    await opened?.take();
    for (const one of [join(store, 'used'), join(store, 'git', 'index'), store]) {
      utimesSync(one, OLD, OLD);
    }

    expect(await sweepStores(root)).toBe(0);
    expect(existsSync(store)).toBe(true);
  });

  it('touches nothing of another form', SLOW, async () => {
    const root = newRoot();
    const other = leftStore(root, 'w1', 'not-a-store', OLD);
    writeFileSync(join(root, 'a-file'), '');

    expect(await sweepStores(root)).toBe(0);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(join(root, 'a-file'))).toBe(true);
  });

  it('finishes a removal that did not end', SLOW, async () => {
    const root = newRoot();
    mkdirSync(join(root, 'w1', '.removing-0123456789ab', 'git'), { recursive: true });

    await sweepStores(root);
    expect(existsSync(join(root, 'w1'))).toBe(false);
  });
});
