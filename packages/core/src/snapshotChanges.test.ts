import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from './agentLoop.js';
import { openBuiltinTools } from './builtinTools.js';
import { hashOf } from './editTools.js';
import { runCommandTool } from './commandTools.js';
import { ReadLedger } from './fileTools.js';
import { SnapshotChanges, type SnapshotFolder } from './snapshotChanges.js';
import { type Snapshot, SnapshotStore } from './snapshotStore.js';
import { TurnChanges } from './turnChanges.js';
import { WriteRecord } from './writeRecord.js';

// The real tools and the real git program work here, on folders of the test.

const base = mkdtempSync(join(tmpdir(), 'icode-turn-'));
// Snapshots in a folder of their own: tidying looks at the folder above them.
afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

/** A program of the project that adds a line to the file it is given. */
const APPEND = "require('node:fs').appendFileSync(process.argv[2], 'command\\n');";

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
  for (const [path, content] of Object.entries({
    'change.js': CHANGE,
    'append.js': APPEND,
    ...files,
  })) {
    write(path, content);
  }
  const set = await openBuiltinTools({ folders: [root] }, undefined, {
    changes: true,
    commands: true,
    snapshots: join(base, 'snapshots', String(made)),
  });
  const conversation = () => conversationIn(set.forConversation(), root, write);
  /** Another conversation in the same folder, with tools of its own. */
  return { ...conversation(), other: conversation };
}

/** The tools of one conversation in a project, and ways to use them as a turn does. */
function conversationIn(
  own: ReturnType<Awaited<ReturnType<typeof openBuiltinTools>>['forConversation']>,
  root: string,
  write: (path: string, content: string) => void,
) {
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
    /** The paths of a turn of which it is not known that the turn changed them. */
    uncertain: async (turn: string): Promise<string[] | string> => {
      const kept = await changes.files(turn);
      return typeof kept === 'string'
        ? kept
        : kept.files.flatMap((one) => (one.uncertain === true ? [one.path] : [])).sort();
    },
    /**
     * Takes a turn back as a client does: asks for its files, then for them
     * to be taken back. Also those that changed while a command ran, as a
     * person asks who was shown them, unless told otherwise.
     */
    back: async (turn: string, unsaved: readonly string[] = [], uncertain = true) => {
      const kept = await changes.files(turn);
      const done = await changes.undo(
        turn,
        typeof kept === 'string' ? 'none' : kept.stamp,
        typeof kept === 'string' ? [] : kept.files.filter((one) => unsaved.includes(one.path)),
        uncertain,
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
    expect(work.changes.keeps('t1')).toBe(false);
    expect(await work.kept('t1')).toBe('nothing-kept');
  });

  it('takes back an edit and what a command did to the same file after it, as one', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'b.txt': 'two\n' });

    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    await work.edit('b.txt', 'two', 'TWO');
    await work.run('node change.js');
    // The tool goes on from what the command left in the file.
    await work.edit('a.txt', 'ONE', 'last');
    work.changes.end('t1');
    expect(work.text('a.txt')).toBe('last\n');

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

  it('leaves an ignored file that a command renamed, also when a tool edited it after that', async () => {
    const work = await project({
      '.gitignore': '.env\n',
      '.env': 'KEY=1\n',
      'move.js': "require('fs').renameSync('.env', 'settings.txt');\n",
    });
    work.changes.begin('t1');
    await work.run('node move.js');
    await work.edit('settings.txt', 'KEY=1', 'KEY=1\nMORE=1');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([
      {
        path: 'settings.txt',
        state: 'left',
        why: 'it was not part of what was kept from before',
      },
    ]);
    expect(work.text('settings.txt')).toBe('KEY=1\nMORE=1\n');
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
    expect(work.changes.keeps('t1')).toBe(false);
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
    expect(work.changes.keeps('t1')).toBe(true);
    expect(await work.kept('t1')).toEqual(['a.txt']);

    expect(await work.back('t1')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('a.txt')).toBe('one\n');
    expect(work.changes.keeps('t1')).toBe(false);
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

describe('the turns of a conversation', SLOW, () => {
  it('are each kept: an earlier one is taken back after a later one, but for what the later one changed', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'first');
    await work.edit('b.txt', 'two', 'first');
    work.changes.end('t1');
    work.changes.begin('t2');
    await work.edit('b.txt', 'first', 'second');
    await work.run('node change.js');
    work.changes.end('t2');
    expect(work.text('a.txt')).toBe('ONE\n');

    // Both the later turn wrote since: they are left.
    expect(await work.back('t1')).toEqual([
      { path: 'a.txt', state: 'left', why: 'it was changed since' },
      { path: 'b.txt', state: 'left', why: 'it was changed since' },
    ]);
    expect(work.changes.keeps('t1')).toBe(false);
    // The later turn is still kept, and is taken back to where it began.
    expect(await work.back('t2')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'b.txt', state: 'restored' },
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'removed' },
    ]);
    expect(work.text('a.txt')).toBe('first\n');
    expect(work.text('b.txt')).toBe('first\n');
  });

  it('are taken back one by one, the latest first, to where the conversation began', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'first');
    work.changes.end('t1');
    work.changes.begin('t2');
    await work.edit('a.txt', 'first', 'second');
    work.changes.end('t2');

    expect(await work.back('t2')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(await work.back('t1')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('a.txt')).toBe('one\n');
  });
});

describe('what the person did while a turn ran', SLOW, () => {
  it("is not the turn's: beside a command, it is not listed and never taken back", async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'mine.txt': 'v1\n' });

    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    // The person saves a file and makes one, before and after the command.
    work.write('mine.txt', 'v2\n');
    await work.run('node change.js');
    work.write('notes.txt', 'notes\n');
    work.changes.end('t1');

    expect(await work.kept('t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    await work.back('t1');
    expect(work.text('mine.txt')).toBe('v2\n');
    expect(work.text('notes.txt')).toBe('notes\n');
    expect(work.text('a.txt')).toBe('one\n');
  });

  it("is not the turn's in a turn that only edits", async () => {
    const work = await project({ 'a.txt': 'one\n', 'mine.txt': 'v1\n' });

    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    work.write('mine.txt', 'v2\n');
    work.write('notes.txt', 'notes\n');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('mine.txt')).toBe('v2\n');
    expect(work.has('notes.txt')).toBe(true);
  });

  it('keeps a file the turn edited from being put back, when the person wrote to it as well', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });

    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    await work.edit('b.txt', 'two', 'TWO');
    work.write('a.txt', 'edited\nand a line of the person\n');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([
      { path: 'a.txt', state: 'left', why: 'it was changed by something else during the turn' },
      { path: 'b.txt', state: 'restored' },
    ]);
    expect(work.text('a.txt')).toBe('edited\nand a line of the person\n');
  });
});

describe('what the person saved before the turn first wrote a file', SLOW, () => {
  it('is never lost: the file is left, since the turn did not start from what the snapshot holds', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });

    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    // After the snapshot from before the turn, and before the turn touches b.
    work.write('b.txt', 'the person wrote this\n');
    await work.edit('b.txt', 'wrote', 'WROTE');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'b.txt', state: 'left', why: 'it was changed by something else during the turn' },
    ]);
    expect(work.text('b.txt')).toBe('the person WROTE this\n');
  });

  it('is never lost after a command either: the edit must start from what the command left', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });

    work.changes.begin('t1');
    await work.run('node change.js');
    work.write('a.txt', 'ONE\nand a line of the person\n');
    await work.edit('a.txt', 'ONE', 'edited');
    work.changes.end('t1');

    const done = await work.back('t1');

    expect(Array.isArray(done) ? done.find((one) => one.path === 'a.txt') : done).toEqual({
      path: 'a.txt',
      state: 'left',
      why: 'it was changed by something else during the turn',
    });
    expect(work.text('a.txt')).toBe('edited\nand a line of the person\n');
  });

  it('does not count for a file the turn made and then wrote again', async () => {
    const work = await project({ 'a.txt': 'one\n' });

    work.changes.begin('t1');
    await (await work.propose('create_file', { path: 'new.txt', content: 'new\n' })).apply();
    await work.edit('new.txt', 'new', 'newer');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([{ path: 'new.txt', state: 'removed' }]);
  });
});

describe('what the person saved while the last snapshot of a turn was taken', SLOW, () => {
  /** A turn in which a tool wrote b.txt, with a store that calls the test before each snapshot. */
  async function toolWrote() {
    made += 1;
    const root = join(base, `work${String(made)}`);
    mkdirSync(root);
    const file = join(root, 'b.txt');
    writeFileSync(file, 'old\n');
    const store = await SnapshotStore.open(join(base, 'snapshots', String(made)), root);
    if (store === undefined) {
      throw new Error('the git program is needed for these tests');
    }
    const hook: { beforeTake?: (() => void) | undefined } = {};
    const changes = new SnapshotChanges(
      [
        {
          root,
          folder: root,
          store: {
            take: () => {
              const call = hook.beforeTake;
              hook.beforeTake = undefined;
              call?.();
              return store.take();
            },
            changed: (before, after) => store.changed(before, after),
            restore: (before, after, keep) => store.restore(before, after, keep),
            covers: (before, path) => store.covers(before, path),
            holds: (snapshot, paths) => store.holds(snapshot, paths),
            idOf: (bytes) => store.idOf(bytes),
            entriesAt: (snapshot, paths) => store.entriesAt(snapshot, paths),
            contentsOf: (ids) => store.contentsOf(ids),
            unseen: (before, after) => store.unseen(before, after),
          },
        },
      ],
      new ReadLedger(),
    );
    changes.begin('t1');
    expect(await changes.canKeep(file)).toBe(true);
    // As a tool that edits does: it writes the file, and says what it found and left.
    const [before, after] = [Buffer.from('old\n'), Buffer.from('agent\n')];
    writeFileSync(file, after);
    changes.made({
      real: file,
      folder: root,
      path: 'a.txt',
      before,
      after,
      hashBefore: hashOf(before),
      hashAfter: hashOf(after),
      mark: changes.mark(),
    });
    return { file, hook, changes };
  }

  it('is never lost: the snapshot holds it, so the file is left', async () => {
    const { file, hook, changes } = await toolWrote();
    hook.beforeTake = () => {
      writeFileSync(file, 'the person saved this\n');
    };
    changes.end('t1');

    const kept = await changes.files('t1');
    const done = await changes.undo('t1', typeof kept === 'string' ? '' : kept.stamp, []);

    expect(done).toEqual([
      {
        folder: expect.any(String) as string,
        path: 'b.txt',
        state: 'left',
        why: 'it was changed by something else during the turn',
      },
    ]);
    expect(readFileSync(file, 'utf8')).toBe('the person saved this\n');
  });

  it('is never lost when the snapshot fails first and is taken again', async () => {
    const { file, hook, changes } = await toolWrote();
    hook.beforeTake = () => {
      writeFileSync(file, 'the person saved this\n');
      throw new Error('held');
    };
    changes.end('t1');

    const kept = await changes.files('t1');
    await changes.undo('t1', typeof kept === 'string' ? '' : kept.stamp, []);

    expect(readFileSync(file, 'utf8')).toBe('the person saved this\n');
  });

  it('does not keep a file from being taken back that holds what the tool left', async () => {
    const { file, changes } = await toolWrote();
    changes.end('t1');

    const kept = await changes.files('t1');
    const done = await changes.undo('t1', typeof kept === 'string' ? '' : kept.stamp, []);

    expect(done).toMatchObject([{ path: 'b.txt', state: 'restored' }]);
    expect(readFileSync(file, 'utf8')).toBe('old\n');
  });
});

describe('what the person saved after a command of the turn had ended', SLOW, () => {
  it('is never lost, also when the uncertain paths are asked for', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    // After the command, and before the turn ends.
    work.write('a.txt', 'ONE\nand a line of the person\n');
    work.changes.end('t1');

    const done = await work.back('t1', [], true);

    expect(Array.isArray(done) ? done.find((one) => one.path === 'a.txt') : done).toEqual({
      path: 'a.txt',
      state: 'left',
      why: 'it was changed by something else during the turn',
    });
    expect(work.text('a.txt')).toBe('ONE\nand a line of the person\n');
  });
});

describe('what the person saved before a command of the turn changed the same file', SLOW, () => {
  const left = (path: string) => ({
    path,
    state: 'left',
    why: 'it was changed by something else during the turn',
  });

  it('is never lost, between an edit and the command', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    work.write('a.txt', 'edited\nthe person\n');
    await work.run('node append.js a.txt');
    work.changes.end('t1');

    expect(await work.back('t1', [], true)).toEqual([left('a.txt')]);
    expect(work.text('a.txt')).toBe('edited\nthe person\ncommand\n');
  });

  it('is never lost, between two commands', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.run('node append.js a.txt');
    work.write('a.txt', 'one\ncommand\nthe person\n');
    await work.run('node append.js a.txt');
    work.changes.end('t1');

    expect(await work.back('t1', [], true)).toEqual([left('a.txt')]);
    expect(work.text('a.txt')).toBe('one\ncommand\nthe person\ncommand\n');
  });

  it('is never lost, in a file the turn had not touched before the command', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    work.write('b.txt', 'the person\n');
    await work.run('node append.js b.txt');
    work.changes.end('t1');

    expect(await work.back('t1', [], true)).toEqual([
      { path: 'a.txt', state: 'restored' },
      left('b.txt'),
    ]);
    expect(work.text('b.txt')).toBe('the person\ncommand\n');
  });

  it('does not keep the file from being taken back when nothing else wrote it', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    await work.run('node append.js a.txt');
    await work.run('node append.js a.txt');
    work.changes.end('t1');
    expect(work.text('a.txt')).toBe('edited\ncommand\ncommand\n');

    expect(await work.back('t1', [], true)).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('a.txt')).toBe('one\n');
  });
});

describe('what changed while a command ran', SLOW, () => {
  it('is named as uncertain, and left until it is asked for in so many words', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'b.txt': 'two\n' });
    work.changes.begin('t1');
    await work.edit('b.txt', 'two', 'TWO');
    await work.run('node change.js');
    work.changes.end('t1');

    expect(await work.uncertain('t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    const why = 'it changed while a command ran, and your own work may be in it';
    expect(await work.back('t1', [], false)).toEqual([
      { path: 'a.txt', state: 'left', why },
      { path: 'b.txt', state: 'restored' },
      { path: 'gone.txt', state: 'left', why },
      { path: 'made.txt', state: 'left', why },
    ]);
    expect(work.text('a.txt')).toBe('ONE\n');
    // They stay kept, and are taken back when the person says so.
    expect(await work.kept('t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    expect(await work.back('t1', [], true)).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'removed' },
    ]);
    expect(work.text('a.txt')).toBe('one\n');
  });

  it('holds what the person saved in that time, which is left with the rest', async () => {
    const work = await project({ 'mine.txt': 'v1\n' });
    work.changes.begin('t1');
    // A command that changes nothing, during which the person saves a file.
    await work.changes.aroundCommand(() => {
      work.write('mine.txt', 'v2\n');
      return Promise.resolve();
    });
    work.changes.end('t1');

    expect(await work.uncertain('t1')).toEqual(['mine.txt']);
    await work.back('t1', [], false);
    expect(work.text('mine.txt')).toBe('v2\n');
  });
});

describe('what another conversation wrote while a command ran', SLOW, () => {
  const why = 'it was changed by something else during the turn';

  it('is never taken back: an edit of the other one', async () => {
    const work = await project({ 'x.txt': 'x\n' });
    const other = work.other();
    work.changes.begin('a1');
    other.changes.begin('b1');
    await work.changes.aroundCommand(async () => {
      await other.edit('x.txt', 'x', 'B');
    });
    work.changes.end('a1');
    other.changes.end('b1');

    expect(await work.back('a1')).toEqual([{ path: 'x.txt', state: 'left', why }]);
    expect(work.text('x.txt')).toBe('B\n');
    // The other one takes its own edit back.
    expect(await other.back('b1')).toEqual([{ path: 'x.txt', state: 'restored' }]);
    expect(work.text('x.txt')).toBe('x\n');
  });

  it('is never taken back: a discard of the other one, which stays discarded', async () => {
    const work = await project({ 'f.txt': 'f\n' });
    const other = work.other();
    other.changes.begin('b1');
    await other.edit('f.txt', 'f', 'B');
    other.changes.end('b1');
    work.changes.begin('a1');
    await work.changes.aroundCommand(async () => {
      await other.back('b1');
    });
    work.changes.end('a1');

    expect(work.text('f.txt')).toBe('f\n');
    expect(await work.back('a1')).toEqual([{ path: 'f.txt', state: 'left', why }]);
    expect(work.text('f.txt')).toBe('f\n');
  });

  it('is never taken back by either, when their commands ran at the same time', async () => {
    const work = await project();
    const other = work.other();
    work.changes.begin('a1');
    other.changes.begin('b1');
    await work.changes.aroundCommand(() =>
      other.changes.aroundCommand(() => {
        work.write('y.txt', 'written\n');
        return Promise.resolve();
      }),
    );
    work.changes.end('a1');
    other.changes.end('b1');

    expect(await work.back('a1')).toEqual([{ path: 'y.txt', state: 'left', why }]);
    expect(await other.back('b1')).toEqual([{ path: 'y.txt', state: 'left', why }]);
    expect(work.text('y.txt')).toBe('written\n');
  });

  it('is known of a command whose turn keeps its changes in memory', async () => {
    const writes = new WriteRecord();
    // A store whose snapshot never comes: the turn keeps its changes in memory.
    const slow = new SnapshotChanges(
      [
        {
          root: base,
          folder: base,
          store: { take: () => new Promise(() => undefined) } as unknown as SnapshotFolder['store'],
        },
      ],
      new ReadLedger(),
      undefined,
      10,
      writes,
    );
    slow.begin('t1');
    const seen = await slow.aroundCommand(() => {
      const other = writes.window({});
      const others = other.others();
      other.end();
      return Promise.resolve(others.unknown);
    });
    slow.end('t1');

    expect(seen).toBe(true);
  });

  it('does not count when it was written before the command began', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'z.txt': 'z\n' });
    const other = work.other();
    other.changes.begin('b1');
    await other.edit('z.txt', 'z', 'B');
    other.changes.end('b1');
    work.changes.begin('a1');
    await work.run('node change.js');
    work.changes.end('a1');

    expect(await work.back('a1')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'removed' },
    ]);
    expect(work.text('z.txt')).toBe('B\n');
  });
});

describe('two places of one set of tools', SLOW, () => {
  it('keep apart who wrote when: a command in one never marks what a command in the other changed', async () => {
    const work = await project();
    made += 1;
    const elsewhere = join(base, `place${String(made)}`);
    mkdirSync(elsewhere);
    const set = await openBuiltinTools({ folders: [work.root] }, undefined, {
      changes: true,
      commands: true,
      snapshots: join(base, 'snapshots', String(made)),
    });
    const place = await set.openPlace([elsewhere]);
    const there = conversationIn(set.forConversation(place), elsewhere, (path, content) => {
      writeFileSync(join(elsewhere, path), content);
    });
    const here = conversationIn(set.forConversation(), work.root, work.write);
    here.changes.begin('a1');
    there.changes.begin('b1');
    await there.changes.aroundCommand(async () => {
      there.write('y.txt', 'written\n');
      await here.run('node append.js x.txt');
    });
    here.changes.end('a1');
    there.changes.end('b1');

    expect(await there.back('b1')).toEqual([{ path: 'y.txt', state: 'removed' }]);
    expect(there.has('y.txt')).toBe(false);
  });
});

describe('folders of the workspace that lie in one another', SLOW, () => {
  it('answer for a file once, by the innermost folder', async () => {
    made += 1;
    const root = join(base, `work${String(made)}`);
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'a.txt'), 'one\n');
    writeFileSync(join(root, 'sub', 'gone.txt'), 'old\n');
    writeFileSync(join(root, 'sub', 'change.js'), CHANGE);
    const set = await openBuiltinTools({ folders: [join(root, 'sub'), root] }, undefined, {
      changes: true,
      commands: true,
      snapshots: join(base, 'snapshots', String(made)),
    });
    const own = set.forConversation();
    const changes = own.changes as SnapshotChanges;
    const signal = new AbortController().signal;
    const command = own.tools.find((one) => one.definition.name === 'run_command');

    changes.begin('t1');
    const proposal = await command?.prepare?.({ command: 'node change.js' }, signal);
    if (proposal === undefined || !('apply' in proposal)) {
      throw new Error('no command was worked out');
    }
    await proposal.apply(signal);
    changes.end('t1');

    const kept = await changes.files('t1');
    if (typeof kept === 'string') {
      throw new Error(kept);
    }
    expect(kept.files.map((one) => one.path).sort()).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    const done = await changes.undo('t1', kept.stamp, [], true);
    expect(typeof done === 'string' ? done : done.map((one) => one.state).sort()).toEqual([
      'removed',
      'restored',
      'restored',
    ]);
    expect(readFileSync(join(root, 'sub', 'a.txt'), 'utf8')).toBe('one\n');
  });
});

describe('when snapshots are taken', () => {
  /** A store that counts, and holds nothing. */
  function counting(take?: (call: number) => Promise<Snapshot>) {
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
              return take?.(calls.take) ?? Promise.resolve(snapshot);
            },
            changed: () => Promise.resolve([{ path: 'a.txt', kind: 'modified' as const }]),
            restore: () => Promise.resolve([]),
            covers: () => Promise.resolve(true),
            holds: () => Promise.resolve(new Map<string, string | undefined>()),
            idOf: () => 'b'.repeat(40),
            entriesAt: () => Promise.resolve(new Map()),
            contentsOf: () => Promise.resolve(new Map()),
            unseen: () => Promise.resolve([]),
          },
        },
      ],
      new ReadLedger(),
      undefined,
      50,
    );
    return { calls, changes, snapshot };
  }

  it('none for a turn that changes nothing', async () => {
    const { calls, changes } = counting();

    changes.begin('t1');
    changes.end('t1');

    expect(await changes.files('t1')).toBe('nothing-kept');
    expect(calls.take).toBe(0);
  });

  it('one before the first change however many are worked out, and none more when none was made', async () => {
    const { calls, changes } = counting();

    changes.begin('t1');
    await Promise.all([changes.canKeep(join(base, 'a.txt')), changes.canKeep(join(base, 'b.txt'))]);
    changes.end('t1');

    expect(await changes.files('t1')).toBe('nothing-kept');
    expect(calls.take).toBe(1);
  });

  it('one after each command, and one when the turn has ended', async () => {
    const { calls, changes } = counting();

    changes.begin('t1');
    expect(await changes.aroundCommand(() => Promise.resolve('ran'))).toBe('ran');
    // Before the turn and after the command.
    expect(calls.take).toBe(2);
    await changes.aroundCommand(() => Promise.resolve('ran'));
    // Before and after the second command.
    expect(calls.take).toBe(4);
    changes.end('t1');

    expect(await changes.files('t1')).toMatchObject({ files: [{ path: 'a.txt' }] });
    expect(calls.take).toBe(5);
  });

  it('none outside a turn, and a change is then one that cannot be taken back', async () => {
    const { calls, changes } = counting();

    expect(await changes.canKeep(join(base, 'a.txt'))).toBe(false);
    expect(await changes.aroundCommand(() => Promise.resolve('ran'))).toBe('ran');
    expect(calls.take).toBe(0);
  });

  it('a snapshot that fails is taken again for the next turn', async () => {
    const { calls, changes, snapshot } = counting((call) =>
      call === 1 ? Promise.reject(new Error('held')) : Promise.resolve(snapshot),
    );

    changes.begin('t1');
    // Kept in memory, as the turn is from here on.
    expect(await changes.canKeep(join(base, 'a.txt'))).toBe(true);
    expect(await changes.canKeep(join(base, 'a.txt'))).toBe(true);
    expect(calls.take).toBe(1);
    changes.end('t1');

    changes.begin('t2');
    expect(await changes.canKeep(join(base, 'a.txt'))).toBe(true);
    expect(calls.take).toBe(2);
  });

  it('a command runs also when no snapshot can be taken', async () => {
    const { changes } = counting(() => Promise.reject(new Error('held')));

    changes.begin('t1');
    expect(await changes.aroundCommand(() => Promise.resolve('ran'))).toBe('ran');
    changes.end('t1');

    expect(await changes.files('t1')).toBe('nothing-kept');
  });

  it('a snapshot that takes long holds neither a change nor a command up for longer than the wait', async () => {
    const { calls, changes } = counting(() => new Promise<Snapshot>(() => undefined));

    changes.begin('t1');

    expect(await changes.canKeep(join(base, 'a.txt'))).toBe(true);
    // The turn is kept in memory now: its command runs at once, between no snapshots.
    expect(await changes.aroundCommand(() => Promise.resolve('ran'))).toBe('ran');
    expect(calls.take).toBe(1);
  });

  it('a turn that ended while its first change waited begins nothing', async () => {
    const late: Snapshot = { id: 'a'.repeat(40), tooLarge: [], leftOut: [] };
    // Longer than the wait for it, and over in the end, as a slow store is.
    const { changes } = counting(
      () =>
        new Promise<Snapshot>((resolve) => {
          setTimeout(() => {
            resolve(late);
          }, 200);
        }),
    );

    changes.begin('t1');
    const asked = changes.canKeep(join(base, 'a.txt'));
    // As when the person stops the reply during the wait.
    changes.end('t1');

    expect(await asked).toBe(false);
    // Nothing is left running: an earlier turn could be asked for.
    expect(await changes.files('t0')).toBe('nothing-kept');
  });

  it('a command that comes first is not held up either, and is then not taken back', async () => {
    const { changes } = counting(() => new Promise<Snapshot>(() => undefined));

    changes.begin('t1');
    expect(await changes.aroundCommand(() => Promise.resolve('ran'))).toBe('ran');
    changes.end('t1');

    expect(await changes.files('t1')).toBe('nothing-kept');
  });
});

describe('a turn for which no snapshot was there in time', SLOW, () => {
  it('is kept in memory for its edits, and is taken back from there', async () => {
    made += 1;
    const root = join(base, `work${String(made)}`);
    mkdirSync(root);
    const file = join(root, 'a.txt');
    writeFileSync(file, 'old\n');
    const never = (): Promise<never> => Promise.reject(new Error('the store is not used'));
    const changes = new SnapshotChanges(
      [
        {
          root,
          folder: root,
          store: {
            take: () => Promise.reject(new Error('held')),
            changed: never,
            restore: never,
            covers: never,
            holds: never,
            idOf: () => 'b'.repeat(40),
            entriesAt: never,
            contentsOf: never,
            unseen: never,
          },
        },
      ],
      new ReadLedger(),
    );
    const [before, after] = [Buffer.from('old\n'), Buffer.from('agent\n')];

    changes.begin('t1');
    expect(await changes.canKeep(file, before)).toBe(true);
    writeFileSync(file, after);
    changes.made({
      real: file,
      folder: root,
      path: 'a.txt',
      before,
      after,
      hashBefore: hashOf(before),
      hashAfter: hashOf(after),
      mark: changes.mark(),
    });
    // While the turn runs, nothing of it is asked for.
    expect(await changes.files('t1')).toBe('running');
    changes.end('t1');

    expect(changes.keeps('t1')).toBe(true);
    const kept = await changes.files('t1');
    if (typeof kept === 'string') {
      throw new Error(kept);
    }
    expect(kept.files).toEqual([{ folder: root, path: 'a.txt' }]);
    const done = await changes.undo('t1', kept.stamp, []);
    expect(done).toMatchObject([{ path: 'a.txt', state: 'restored' }]);
    expect(readFileSync(file, 'utf8')).toBe('old\n');
    expect(changes.keeps('t1')).toBe(false);
  });
});

describe('a command that only looks', () => {
  it('runs without snapshots around it, and any other runs between them', async () => {
    const around: string[] = [];
    const tool = runCommandTool(
      { root: base },
      {
        shell: 'posix',
        run: () => Promise.resolve({ ended: 'exited', exitCode: 0, output: '', truncated: false }),
        around: (run) => {
          around.push('around');
          return run();
        },
      },
    );
    const signal = new AbortController().signal;
    const apply = async (command: string): Promise<void> => {
      const proposal = await tool.prepare?.({ command }, signal);
      if (proposal !== undefined && 'apply' in proposal) {
        await proposal.apply(signal);
      }
    };

    await apply('pwd');
    expect(around).toEqual([]);
    await apply('node change.js');
    expect(around).toEqual(['around']);
  });
});

describe('without a usable place for snapshots', () => {
  it('what a turn changed is kept in memory, as before', async () => {
    const root = join(base, 'plain');
    mkdirSync(root);

    const set = await openBuiltinTools({ folders: [root] }, undefined, { changes: true });

    expect(set.forConversation().changes).toBeInstanceOf(TurnChanges);
  });

  it('a place inside the workspace is not used, and nothing is made there', async () => {
    const root = join(base, 'holds-place');
    mkdirSync(root);

    const set = await openBuiltinTools({ folders: [root] }, undefined, {
      changes: true,
      snapshots: join(root, 'storage', 'snapshots'),
    });

    expect(set.forConversation().changes).toBeInstanceOf(TurnChanges);
    expect(existsSync(join(root, 'storage'))).toBe(false);
  });
});

describe('what a turn changed, for a review', SLOW, () => {
  it('gives each path as the snapshot from before holds it, by its exact name', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'same.txt': 'same\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');

    const review = await work.changes.review('t1');
    if (typeof review === 'string') {
      throw new Error(review);
    }
    expect(review.files.map(({ path, before }) => ({ path, before }))).toStrictEqual([
      { path: 'a.txt', before: { state: 'file', size: 4, text: true } },
      { path: 'gone.txt', before: { state: 'file', size: 4, text: true } },
      { path: 'made.txt', before: { state: 'absent' } },
    ]);
    const bytes = await work.changes.beforeOf('t1', review.stamp, work.root, 'gone.txt');
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe('old\n');
    // Only a path of the turn, under the name of the list that was looked at.
    expect(await work.changes.beforeOf('t1', review.stamp, work.root, 'same.txt')).toStrictEqual({
      why: 'it is not a file this message changed',
    });
    expect(await work.changes.beforeOf('t1', 'another', work.root, 'a.txt')).toBe('out-of-date');
    expect(await work.changes.beforeOf('t2', review.stamp, work.root, 'a.txt')).toBe(
      'nothing-kept',
    );
  });

  it('gives nothing once the turn was taken back', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');
    const review = await work.changes.review('t1');
    await work.back('t1');

    const stamp = typeof review === 'string' ? 'none' : review.stamp;
    expect(await work.changes.beforeOf('t1', stamp, work.root, 'a.txt')).toBe('nothing-kept');
  });
});
