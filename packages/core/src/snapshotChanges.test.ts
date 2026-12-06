import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from './agentLoop.js';
import { openBuiltinTools } from './builtinTools.js';
import { ReadLedger } from './fileTools.js';
import { SnapshotChanges } from './snapshotChanges.js';
import type { Snapshot } from './snapshotStore.js';
import { TurnChanges } from './turnChanges.js';

// The real tools and the real git program work here, on folders of the test.

const base = mkdtempSync(join(tmpdir(), 'icode-turn-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

// Each call of the git program takes a while, most of all on Windows.
const SLOW = { timeout: 60_000 };

/** A program of the project that changes one file, makes one and removes one. */
const CHANGE = [
  "const fs = require('node:fs');",
  "fs.writeFileSync('a.txt', 'ONE\\n');",
  "fs.writeFileSync('made.txt', 'made\\n');",
  "fs.rmSync('gone.txt');",
].join('\n');

let made = 0;
/** A project, and the tools of one conversation in it, with snapshots beside it. */
async function project(files: Record<string, string> = {}) {
  made += 1;
  const root = join(base, `work${String(made)}`);
  mkdirSync(root);
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const [path, content] of Object.entries({ 'change.js': CHANGE, ...files })) {
    write(path, content);
  }
  const set = await openBuiltinTools({ folders: [root] }, undefined, {
    changes: true,
    commands: true,
    snapshots: join(base, `snapshots${String(made)}`),
  });
  const own = set.forConversation();
  const changes = own.changes;
  if (!(changes instanceof SnapshotChanges)) {
    throw new Error('the git program is needed for these tests');
  }
  const signal = new AbortController().signal;
  const tool = (name: string): Tool => {
    const found = own.tools.find((one) => one.definition.name === name);
    if (found === undefined) {
      throw new Error(`no tool ${name}`);
    }
    return found;
  };
  const propose = async (name: string, input: Record<string, unknown>) => {
    const answer = await tool(name).prepare?.(input, signal);
    if (answer === undefined || !('apply' in answer)) {
      throw new Error('no change was worked out');
    }
    return answer;
  };
  const read = async (path: string): Promise<void> => {
    const { delivered } = await tool('read_file').run({ path }, signal);
    delivered?.();
  };
  return {
    root,
    changes,
    write,
    read,
    propose,
    text: (path: string): string => readFileSync(join(root, path), 'utf8'),
    has: (path: string): boolean => existsSync(join(root, path)),
    run: async (command: string): Promise<ToolOutcome> =>
      (await propose('run_command', { command })).apply(signal),
    edit: async (path: string, old_text: string, new_text: string): Promise<ToolOutcome> => {
      await read(path);
      return (await propose('edit_file', { path, old_text, new_text })).apply(signal);
    },
    /** The paths kept of a turn, in order of their names. */
    kept: async (turn: string): Promise<string[] | string> => {
      const kept = await changes.files(turn);
      return typeof kept === 'string' ? kept : kept.files.map((one) => one.path).sort();
    },
    /** Takes a turn back as a client does: asks for its files, then for them to be taken back. */
    back: async (turn: string, unsaved: readonly string[] = []) => {
      const kept = await changes.files(turn);
      const done = await changes.undo(
        turn,
        typeof kept === 'string' ? 'none' : kept.stamp,
        typeof kept === 'string' ? [] : kept.files.filter((one) => unsaved.includes(one.path)),
      );
      return typeof done === 'string'
        ? done
        : [...done]
            .sort((a, b) => (a.path < b.path ? -1 : 1))
            .map(({ path, state, why }) => ({
              path,
              state,
              ...(why === undefined ? {} : { why }),
            }));
    },
  };
}

describe('what a turn changed, kept by snapshots', SLOW, () => {
  it('takes back what a command changed, made and removed', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'same.txt': 'same\n' });

    work.changes.begin('t1');
    expect((await work.run('node change.js')).failed).toBe(false);
    work.changes.end('t1');

    expect(await work.kept('t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    expect(await work.back('t1')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'removed' },
    ]);
    expect(work.text('a.txt')).toBe('one\n');
    expect(work.text('gone.txt')).toBe('old\n');
    expect(work.has('made.txt')).toBe(false);
    expect(work.text('same.txt')).toBe('same\n');
    // Nothing of the turn is kept any longer.
    expect(work.changes.turn).toBeUndefined();
    expect(await work.kept('t1')).toBe('nothing-kept');
  });

  it('takes back an edit and what a command did to the same file after it, as one', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'b.txt': 'two\n' });

    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    await work.edit('b.txt', 'two', 'TWO');
    await work.run('node change.js');
    work.changes.end('t1');

    await work.back('t1');

    expect(work.text('a.txt')).toBe('one\n');
    expect(work.text('b.txt')).toBe('two\n');
    expect(work.text('gone.txt')).toBe('old\n');
  });

  it('says of a change whether it can be taken back: not in a file the folder ignores', async () => {
    const work = await project({
      '.gitignore': 'out/\n',
      'a.txt': 'one\n',
      'out/built.txt': 'built\n',
    });

    work.changes.begin('t1');
    await work.read('a.txt');
    await work.read('out/built.txt');
    const usual = await work.propose('edit_file', {
      path: 'a.txt',
      old_text: 'one',
      new_text: 'x',
    });
    const ignored = await work.propose('edit_file', {
      path: 'out/built.txt',
      old_text: 'built',
      new_text: 'x',
    });
    const fresh = await work.propose('create_file', { path: 'new.txt', content: 'new\n' });
    const freshIgnored = await work.propose('create_file', { path: 'out/new.txt', content: 'n\n' });
    work.changes.end('t1');

    expect(usual.ask).toMatchObject({ undoable: true });
    expect(fresh.ask).toMatchObject({ undoable: true });
    expect(ignored.ask).toMatchObject({ undoable: false });
    expect(freshIgnored.ask).toMatchObject({ undoable: false });
  });

  it('leaves what the person changed since, and takes back the rest', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');
    expect(await work.kept('t1')).toHaveLength(3);
    work.write('a.txt', 'the person wrote this\n');

    expect(await work.back('t1')).toEqual([
      { path: 'a.txt', state: 'left', why: 'it was changed since' },
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'removed' },
    ]);
    expect(work.text('a.txt')).toBe('the person wrote this\n');
    expect(work.changes.turn).toBeUndefined();
  });

  it('keeps a file with unsaved changes for a second try, and answers for nothing twice', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');

    expect(await work.back('t1', ['a.txt'])).toEqual([
      { path: 'a.txt', state: 'left', why: 'it has unsaved changes in the editor' },
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'removed' },
    ]);
    expect(work.changes.turn).toBe('t1');
    expect(await work.kept('t1')).toEqual(['a.txt']);

    expect(await work.back('t1')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('a.txt')).toBe('one\n');
    expect(work.changes.turn).toBeUndefined();
  });

  it('refuses a list that is no longer the one that was looked at', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');

    expect(await work.changes.undo('t1', 'another', [])).toBe('out-of-date');
    expect(await work.changes.undo('t2', 'another', [])).toBe('nothing-kept');
    expect(work.text('a.txt')).toBe('ONE\n');
  });

  it('keeps the turn before when a turn changed nothing, and answers nothing while one runs', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');

    work.changes.begin('t2');
    expect(await work.changes.files('t1')).toBe('running');
    // A command that changes nothing in the folder.
    await work.run('node --version');
    work.changes.end('t2');

    expect(await work.kept('t2')).toBe('nothing-kept');
    expect(await work.kept('t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
  });
});

describe('when snapshots are taken', () => {
  /** A store that counts, and holds nothing. */
  function counting() {
    const snapshot: Snapshot = { id: 'a'.repeat(40), tooLarge: [], leftOut: [] };
    const calls = { take: 0 };
    const changes = new SnapshotChanges(
      [
        {
          root: base,
          folder: base,
          store: {
            take: () => {
              calls.take += 1;
              return Promise.resolve(snapshot);
            },
            changed: () => Promise.resolve([]),
            restore: () => Promise.resolve([]),
            covers: () => Promise.resolve(true),
          },
        },
      ],
      new ReadLedger(),
    );
    return { calls, changes };
  }

  it('none for a turn that changes nothing', async () => {
    const { calls, changes } = counting();

    changes.begin('t1');
    changes.end('t1');

    expect(await changes.files('t1')).toBe('nothing-kept');
    expect(calls.take).toBe(0);
  });

  it('one before the first change however many follow, and one when the turn has ended', async () => {
    const { calls, changes } = counting();

    changes.begin('t1');
    await Promise.all([
      changes.canKeep(join(base, 'a.txt')),
      changes.beforeChange(),
      changes.canKeep(join(base, 'b.txt')),
    ]);
    expect(calls.take).toBe(1);
    changes.end('t1');
    await changes.files('t1');

    expect(calls.take).toBe(2);
  });

  it('none outside a turn, and a change is then one that cannot be taken back', async () => {
    const { calls, changes } = counting();

    expect(await changes.canKeep(join(base, 'a.txt'))).toBe(false);
    expect(calls.take).toBe(0);
  });
});

describe('without a place for snapshots', () => {
  it('what a turn changed is kept in memory, as before', async () => {
    const root = join(base, 'plain');
    mkdirSync(root);

    const set = await openBuiltinTools({ folders: [root] }, undefined, { changes: true });

    expect(set.forConversation().changes).toBeInstanceOf(TurnChanges);
  });
});
