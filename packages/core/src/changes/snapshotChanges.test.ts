import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from '../loop/agentLoop.js';
import { openBuiltinTools } from '../tools/builtinTools.js';
import { hashOf } from '../tools/editTools.js';
import { COMMAND_NOT_KEPT, runCommandTool } from '../tools/commandTools.js';
import { ReadLedger } from '../tools/fileTools.js';
import { SnapshotChanges, UNCERTAIN, type SnapshotFolder } from './snapshotChanges.js';
import { type Snapshot, SnapshotStore } from './snapshotStore.js';
import { CHANGED_WHILE_ASKED, NOT_KEPT_NOW, TurnChanges } from './turnChanges.js';
import type { KeptSide } from './turnReview.js';
import { WriteRecord } from './writeRecord.js';

// The real tools and the real git program work here, on folders of the test.

// By its real name, as the workspace gives it: the folder for temporary files can be a link.
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'icode-turn-')));
// Snapshots in a folder of their own: tidying looks at the folder above them.
afterAll(async () => {
  // Without holding up the process: a folder of Windows is free once the last program in it has ended.
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

const REMOVE = process.platform === 'win32' ? 'Remove-Item' : 'rm';
const SIGNAL = new AbortController().signal;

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
    kept: async (turn: string): Promise<string[]> =>
      (await changes.files(turn)).map((one) => one.path).sort(),
    /** The paths of a turn of which it is not known that the turn changed them. */
    uncertain: async (turn: string): Promise<string[]> =>
      (await changes.files(turn))
        .flatMap((one) => (one.uncertain === true ? [one.path] : []))
        .sort(),
    /**
     * Takes a turn back inside a turn of its own, as a reply does that the
     * person asked for it. The turn that did it is named after the one it
     * took back. With `uncertain`, what is left since it changed while a
     * command ran is asked for once more, as after a yes of the person to
     * those files, and with `anyway` everything is.
     */
    back: async (turn: string, yes: 'uncertain' | 'anyway' | 'none' = 'uncertain') => {
      changes.begin(`back ${turn}`);
      const first = await changes.takeBack({ turns: [turn], allowed: () => yes === 'anyway' });
      const open = new Set(
        (first ?? []).flatMap(({ path, why }) =>
          yes === 'uncertain' && why === UNCERTAIN ? [path] : [],
        ),
      );
      const wanted = ({ path }: { path: string }): boolean => open.has(path);
      const then =
        open.size === 0
          ? []
          : await changes.takeBack({ turns: [turn], wanted, allowed: () => true });
      const done = [...(first ?? []).filter((one) => !wanted(one)), ...(then ?? [])];
      changes.end(`back ${turn}`);
      return done
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map(({ path, state, why }) => ({ path, state, ...(why === undefined ? {} : { why }) }));
    },
  };
}

describe('what a turn changed, kept by snapshots', SLOW, () => {
  it('takes back what a command changed, made and removed', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n', 'same.txt': 'same\n' });

    work.changes.begin('t1');
    expect(await work.run('node change.js')).toMatchObject({
      failed: false,
      changed: {
        files: [
          { path: 'a.txt', how: 'edited' },
          { path: 'gone.txt', how: 'deleted' },
          { path: 'made.txt', how: 'made' },
        ],
      },
    });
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
  });

  it('deletes a file it made in an earlier turn as ordinary work, as long as nobody else changed it', async () => {
    const work = await project({ 'theirs.txt': 'theirs\n' });
    const asks = async (path: string): Promise<boolean> => {
      const { ask } = await work.propose('run_command', { command: `${REMOVE} ${path}` });
      return (ask as { ordinary?: boolean }).ordinary !== true;
    };
    const create = async (path: string): Promise<void> => {
      await (await work.propose('create_file', { path, content: 'mine\n' })).apply(SIGNAL);
    };
    work.changes.begin('t1');
    await create('mine.txt');
    await create('other.txt');
    await work.edit('mine.txt', 'mine', 'mine too');
    await work.edit('theirs.txt', 'theirs', 'edited');
    // To take this turn back does not bring it back.
    expect(await asks('mine.txt')).toBe(true);
    work.changes.end('t1');

    work.changes.begin('t2');
    work.write('other.txt', 'changed by the person\n');
    expect(await asks('mine.txt')).toBe(false);
    expect(await asks('other.txt')).toBe(true);
    expect(await asks('theirs.txt')).toBe(true);
    const late = await work.propose('run_command', { command: `${REMOVE} mine.txt` });
    work.write('mine.txt', 'changed\n');
    expect(await late.apply(SIGNAL)).toMatchObject({ failed: true });
    expect(work.text('mine.txt')).toBe('changed\n');
    work.write('mine.txt', 'mine too\n');
    await work.run(`${REMOVE} mine.txt`);
    expect(work.has('mine.txt')).toBe(false);
    work.changes.end('t2');

    await work.back('t2');
    expect(work.text('mine.txt')).toBe('mine too\n');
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
  });

  it('keeps the turn before when a turn changed nothing, and names it while one runs', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');

    work.changes.begin('t2');
    expect(await work.kept('t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    // A command that changes nothing in the folder.
    await work.run('node --version');
    work.changes.end('t2');

    expect(await work.kept('t2')).toEqual([]);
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
      { path: 'a.txt', state: 'left', why: 'something else changed it during that reply' },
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
      { path: 'b.txt', state: 'left', why: 'something else changed it during that reply' },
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

    expect(done.find((one) => one.path === 'a.txt')).toEqual({
      path: 'a.txt',
      state: 'left',
      why: 'something else changed it during that reply',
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
            restore: (before, after, keep, hooks) => store.restore(before, after, keep, hooks),
            covers: (before, path) => store.covers(before, path),
            holds: (snapshot, paths) => store.holds(snapshot, paths),
            idOf: (bytes) => store.idOf(bytes),
            unseen: (before, after) => store.unseen(before, after),
            entriesAt: (snapshot, paths) => store.entriesAt(snapshot, paths),
            contentsOf: (ids) => store.contentsOf(ids),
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

    changes.begin('t2');
    const done = await changes.takeBack({ turns: ['t1'] });

    expect(done).toEqual([
      {
        folder: expect.any(String) as string,
        path: 'b.txt',
        state: 'left',
        why: 'something else changed it during that reply',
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

    changes.begin('t2');
    await changes.takeBack({ turns: ['t1'] });

    expect(readFileSync(file, 'utf8')).toBe('the person saved this\n');
  });

  it('does not keep a file from being taken back that holds what the tool left', async () => {
    const { file, changes } = await toolWrote();
    changes.end('t1');

    changes.begin('t2');
    const done = await changes.takeBack({ turns: ['t1'] });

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

    const done = await work.back('t1');

    expect(done.find((one) => one.path === 'a.txt')).toEqual({
      path: 'a.txt',
      state: 'left',
      why: 'something else changed it during that reply',
    });
    expect(work.text('a.txt')).toBe('ONE\nand a line of the person\n');
  });
});

describe('what the person saved before a command of the turn changed the same file', SLOW, () => {
  const left = (path: string) => ({
    path,
    state: 'left',
    why: 'something else changed it during that reply',
  });

  it('is never lost, between an edit and the command', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    work.write('a.txt', 'edited\nthe person\n');
    await work.run('node append.js a.txt');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([left('a.txt')]);
    expect(work.text('a.txt')).toBe('edited\nthe person\ncommand\n');
  });

  it('is never lost, between two commands', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.run('node append.js a.txt');
    work.write('a.txt', 'one\ncommand\nthe person\n');
    await work.run('node append.js a.txt');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([left('a.txt')]);
    expect(work.text('a.txt')).toBe('one\ncommand\nthe person\ncommand\n');
  });

  it('is never lost, in a file the turn had not touched before the command', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'edited');
    work.write('b.txt', 'the person\n');
    await work.run('node append.js b.txt');
    work.changes.end('t1');

    expect(await work.back('t1')).toEqual([{ path: 'a.txt', state: 'restored' }, left('b.txt')]);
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

    expect(await work.back('t1')).toEqual([{ path: 'a.txt', state: 'restored' }]);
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
    const why = UNCERTAIN;
    expect(await work.back('t1', 'none')).toEqual([
      { path: 'a.txt', state: 'left', why },
      { path: 'b.txt', state: 'restored' },
      // There is nothing in a file that is gone, so nothing can be lost.
      { path: 'gone.txt', state: 'restored' },
      { path: 'made.txt', state: 'left', why },
    ]);
    expect(work.text('a.txt')).toBe('ONE\n');
    // They are taken back when the person says so.
    expect(await work.back('t1')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'b.txt', state: 'left', why: 'it already is as it was before' },
      { path: 'gone.txt', state: 'left', why: 'it already is as it was before' },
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
    await work.back('t1', 'none');
    expect(work.text('mine.txt')).toBe('v2\n');
  });
});

describe('what another conversation wrote while a command ran', SLOW, () => {
  const why = 'something else changed it during that reply';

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

  it('is never taken back: what the other one took back, which stays taken back', async () => {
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
    expect(kept.map((one) => one.path).sort()).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    changes.begin('t2');
    const done = await changes.takeBack({ turns: ['t1'], allowed: () => true });
    expect(done?.map((one) => one.state).sort()).toEqual(['removed', 'restored', 'restored']);
    expect(readFileSync(join(root, 'sub', 'a.txt'), 'utf8')).toBe('one\n');
  });
});

describe('when snapshots are taken', () => {
  /** A store that counts, and holds nothing. */
  function counting(take?: (call: number) => Promise<Snapshot>) {
    const snapshot: Snapshot = { id: 'a'.repeat(40), leftOut: [] };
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
            unseen: () => Promise.resolve([]),
            entriesAt: () => Promise.resolve(new Map()),
            contentsOf: () => Promise.resolve(new Map()),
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

    expect(await changes.files('t1')).toEqual([]);
    expect(calls.take).toBe(0);
  });

  it('one before the first change however many are worked out, and none more when none was made', async () => {
    const { calls, changes } = counting();

    changes.begin('t1');
    await Promise.all([changes.canKeep(join(base, 'a.txt')), changes.canKeep(join(base, 'b.txt'))]);
    changes.end('t1');

    expect(await changes.files('t1')).toEqual([]);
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

    expect(await changes.files('t1')).toMatchObject([{ path: 'a.txt' }]);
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

  it.each([
    ['none can be taken', () => Promise.reject(new Error('held'))],
    ['they take too long', () => new Promise<Snapshot>(() => undefined)],
    [
      'the one after it fails',
      (call: number, snapshot: Snapshot) =>
        call === 1 ? Promise.resolve(snapshot) : Promise.reject(new Error('held')),
    ],
  ])('a command runs all the same, and its reply is named as short: %s', async (_, take) => {
    const { changes, snapshot } = counting((call) => take(call, snapshot));
    let short = 0;

    changes.begin('t1', 'Delete it');
    const ran = await changes.aroundCommand(
      () => Promise.resolve('ran'),
      () => {
        short += 1;
      },
    );
    // Not while it runs: its list is not known before it has ended.
    expect(await changes.replies()).toEqual([]);
    changes.end('t1');

    expect([ran, short]).toEqual(['ran', 1]);
    expect(await changes.files('t1')).toEqual([]);
    changes.begin('t2');
    expect(await changes.replies()).toEqual([
      { turn: 't1', number: 1, said: 'Delete it', files: [], tookBack: [], gap: 'command' },
    ]);
  });

  it('a turn whose last snapshot fails is named as one of which nothing is kept', async () => {
    const { changes, snapshot } = counting((call) =>
      call <= 2 ? Promise.resolve(snapshot) : Promise.reject(new Error('held')),
    );
    let short = 0;

    changes.begin('t1', 'Run it');
    await changes.aroundCommand(
      () => Promise.resolve('ran'),
      () => {
        short += 1;
      },
    );
    changes.end('t1');

    expect(short).toBe(0);
    expect(await changes.replies()).toMatchObject([{ number: 1, files: [], gap: 'all' }]);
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
    const late: Snapshot = { id: 'a'.repeat(40), leftOut: [] };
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
    expect(await changes.files('t0')).toEqual([]);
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
            unseen: never,
            entriesAt: never,
            contentsOf: never,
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
    changes.end('t1');

    expect(await changes.files('t1')).toEqual([{ folder: root, path: 'a.txt' }]);
    changes.begin('t2');
    expect(await changes.takeBack({ turns: ['t1'] })).toMatchObject([
      { path: 'a.txt', state: 'restored' },
    ]);
    expect(readFileSync(file, 'utf8')).toBe('old\n');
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

  it('is told apart from one whose changes could not be kept, which the model is told', async () => {
    const content = async (kept: boolean): Promise<string> => {
      const tool = runCommandTool(
        { root: base },
        {
          shell: 'posix',
          run: () =>
            Promise.resolve({ ended: 'exited', exitCode: 0, output: 'ran', truncated: false }),
          around: (run, notKept) => {
            if (!kept) {
              notKept();
            }
            return run();
          },
        },
      );
      const got = await tool.prepare?.({ command: 'node x.js' }, new AbortController().signal);
      return got !== undefined && 'apply' in got ? (await got.apply()).content : '';
    };

    expect(await content(true)).toBe('Exit code 0.\nran');
    expect(await content(false)).toBe(`${COMMAND_NOT_KEPT}\nExit code 0.\nran`);
  });
});

describe('without a usable place for snapshots', () => {
  it('what a turn changed is kept in memory', async () => {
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

describe('taking back, as a change of the turn that does it', SLOW, () => {
  it('puts back also what something else left there, once that is allowed, and gives it back', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'one\n', 'c.txt': 'one\n' });
    work.changes.begin('t1');
    for (const path of ['a.txt', 'b.txt', 'c.txt']) {
      await work.edit(path, 'one', 'two');
    }
    work.changes.end('t1');
    await work.changes.files('t1');
    work.write('a.txt', 'mine\n');
    rmSync(join(work.root, 'b.txt'));

    expect((await work.back('t1')).map(({ state }) => state)).toEqual(['left', 'left', 'restored']);
    expect(work.text('a.txt')).toBe('mine\n');
    expect((await work.back('t1', 'anyway')).slice(0, 2)).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'b.txt', state: 'restored' },
    ]);
    expect(work.text('a.txt')).toBe('one\n');
    // The work of the person was kept before it was replaced.
    await work.back('back t1');
    expect(work.text('a.txt')).toBe('mine\n');
    expect(work.has('b.txt')).toBe(false);
  });

  it('leaves what was saved after the question, also when putting back is allowed', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'two');
    work.changes.end('t1');
    await work.changes.files('t1');
    work.write('a.txt', 'mine\n');
    work.changes.begin('t2');
    await work.changes.hold();
    work.write('a.txt', 'mine, and more\n');

    const done = await work.changes.takeBack({ turns: ['t1'], allowed: () => true });

    expect(done).toMatchObject([{ state: 'left', why: NOT_KEPT_NOW }]);
    expect(work.text('a.txt')).toBe('mine, and more\n');
  });

  it('never loses what the person saved after a command of the same turn, before or after the question', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'one\n', 'c.txt': 'one\n' });
    work.changes.begin('t1');
    for (const path of ['a.txt', 'b.txt', 'c.txt']) {
      await work.edit(path, 'one', 'two');
    }
    work.changes.end('t1');
    work.changes.begin('t2');
    for (const path of ['a.txt', 'b.txt', 'c.txt']) {
      await work.run(`node append.js ${path}`);
    }
    work.write('a.txt', 'saved before the question\n');
    const asked = await work.propose('undo_changes', { replies: [1], question: 'Lose it?' });
    work.write('b.txt', 'saved while the question stood\n');

    const told = await asked.apply(new AbortController().signal);

    expect(told.content.split('\n')).toEqual([
      `a.txt: left as it is, ${NOT_KEPT_NOW}`,
      `b.txt: left as it is, ${CHANGED_WHILE_ASKED}`,
      // It could hold what the person saved while the command ran.
      `c.txt: left as it is, ${NOT_KEPT_NOW}`,
    ]);
    expect(work.text('a.txt')).toBe('saved before the question\n');
    expect(work.text('b.txt')).toBe('saved while the question stood\n');
    const written = work.text('c.txt');
    expect(written).not.toBe('one\n');
    // The next turn puts it back, and can give back what it held.
    work.changes.end('t2');
    await work.back('t1', 'anyway');
    expect(work.text('c.txt')).toBe('one\n');
    await work.back('back t1', 'none');
    expect(work.text('c.txt')).toBe(written);
  });

  it('is itself taken back, so that every file is again as the first turn left it', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'old\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    work.changes.end('t1');
    await work.back('t1');
    expect(work.text('a.txt')).toBe('one\n');

    // What the undo changed is known to be its own: no word of the person is needed.
    expect(await work.kept('back t1')).toEqual(['a.txt', 'gone.txt', 'made.txt']);
    expect(await work.uncertain('back t1')).toEqual([]);
    expect(await work.back('back t1', 'none')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'gone.txt', state: 'removed' },
      { path: 'made.txt', state: 'restored' },
    ]);
    expect(work.text('a.txt')).toBe('ONE\n');
    expect(work.has('gone.txt')).toBe(false);
    expect(work.text('made.txt')).toBe('made\n');
    // And once more, to where it all began.
    await work.back('back back t1', 'none');
    expect(work.text('a.txt')).toBe('one\n');
    expect(work.text('gone.txt')).toBe('old\n');
    expect(work.has('made.txt')).toBe(false);
  });

  it('goes back over several turns, the latest first whatever order they were named in', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    for (const [turn, from, to] of [
      ['t1', 'one', 'first'],
      ['t2', 'first', 'second'],
      ['t3', 'second', 'third'],
    ] as const) {
      work.changes.begin(turn);
      await work.edit('a.txt', from, to);
      work.changes.end(turn);
    }
    work.changes.begin('t4');
    const done = await work.changes.takeBack({ turns: ['t2', 't3'] });
    work.changes.end('t4');

    // In any other order the first would find content that is not its own, and be left.
    expect(done?.map(({ state }) => state)).toEqual(['restored', 'restored']);
    expect(work.text('a.txt')).toBe('first\n');
    // The whole step back is one change of the turn that made it.
    await work.back('t4');
    expect(work.text('a.txt')).toBe('third\n');
  });

  it('touches only the files that were meant, and no other file of the turn', async () => {
    const work = await project({ 'style.css': 'old\n', 'index.html': 'old\n' });
    work.changes.begin('t1');
    await work.edit('style.css', 'old', 'new');
    await work.edit('index.html', 'old', 'new');
    work.changes.end('t1');
    work.changes.begin('t2');
    const done = await work.changes.takeBack({
      turns: ['t1'],
      wanted: ({ path }) => path.endsWith('.css'),
    });
    work.changes.end('t2');

    expect(done).toMatchObject([{ path: 'style.css', state: 'restored' }]);
    expect(work.text('style.css')).toBe('old\n');
    expect(work.text('index.html')).toBe('new\n');
  });

  it('is one change with an edit the turn makes of the same file after it', async () => {
    const work = await project({ 'a.txt': 'one\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'first');
    work.changes.end('t1');
    work.changes.begin('t2');
    await work.changes.takeBack({ turns: ['t1'] });
    await work.edit('a.txt', 'one', 'other');
    work.changes.end('t2');

    expect(await work.back('t2')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('a.txt')).toBe('first\n');
  });

  it('is not counted to a later turn, and is named with the turn it took back', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    work.changes.begin('t1', 'make it better');
    await work.edit('a.txt', 'one', 'first');
    work.changes.end('t1');
    await work.back('t1');
    work.changes.begin('t3', 'now b');
    await work.edit('b.txt', 'two', 'first');
    work.changes.end('t3');
    work.changes.begin('t4');

    expect(
      (await work.changes.replies()).map(({ number, said, files, tookBack }) => ({
        number,
        said,
        files: files.map((file) => file.path),
        tookBack,
      })),
    ).toEqual([
      { number: 3, said: 'now b', files: ['b.txt'], tookBack: [] },
      { number: 2, said: '', files: ['a.txt'], tookBack: [1] },
      { number: 1, said: 'make it better', files: ['a.txt'], tookBack: [] },
    ]);
  });

  it('stops between two files, tells which were done, and can be taken back so far', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'first');
    await work.edit('b.txt', 'two', 'first');
    work.changes.end('t1');
    work.changes.begin('t2');
    let looked = 0;
    const done = await work.changes.takeBack({
      turns: ['t1'],
      stop: () => {
        looked += 1;
        return looked > 1 ? 'stopped' : undefined;
      },
    });
    work.changes.end('t2');

    expect(done?.map(({ path, state, why }) => [path, state, why])).toEqual([
      ['a.txt', 'restored', undefined],
      ['b.txt', 'left', 'stopped'],
    ]);
    expect([work.text('a.txt'), work.text('b.txt')]).toEqual(['one\n', 'first\n']);
    expect(await work.back('t2')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect(work.text('a.txt')).toBe('first\n');
  });

  it('leaves a file the turn that does it could not give back again', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    work.changes.begin('t1');
    await work.edit('a.txt', 'one', 'first');
    work.changes.end('t1');
    await work.changes.files('t1');
    work.changes.begin('t2');
    // Its snapshot from before holds something the person then changed back.
    work.write('a.txt', 'the person\n');
    await work.edit('b.txt', 'two', 'TWO');
    work.write('a.txt', 'first\n');
    const done = await work.changes.takeBack({ turns: ['t1'] });

    expect(done).toMatchObject([{ path: 'a.txt', state: 'left', why: NOT_KEPT_NOW }]);
    expect(work.text('a.txt')).toBe('first\n');
  });

  it('works for two conversations in one folder, each over its own changes', async () => {
    const work = await project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    const other = work.other();
    work.changes.begin('a1');
    await work.edit('a.txt', 'one', 'first');
    work.changes.end('a1');
    other.changes.begin('b1');
    await other.edit('b.txt', 'two', 'other');
    await other.edit('a.txt', 'first', 'other');
    other.changes.end('b1');

    // The other one wrote the file since: it is left, and stays theirs to take back.
    expect(await work.back('a1')).toEqual([
      { path: 'a.txt', state: 'left', why: 'it was changed since' },
    ]);
    expect(await other.back('b1')).toEqual([
      { path: 'a.txt', state: 'restored' },
      { path: 'b.txt', state: 'restored' },
    ]);
    expect(await work.back('a1')).toEqual([{ path: 'a.txt', state: 'restored' }]);
    expect([work.text('a.txt'), work.text('b.txt')]).toEqual(['one\n', 'two\n']);
  });

  it('works across a turn kept in memory and one kept by snapshots, both ways', async () => {
    made += 1;
    const root = join(base, `work${String(made)}`);
    mkdirSync(root);
    const file = join(root, 'a.txt');
    writeFileSync(file, 'zero\n');
    const store = await SnapshotStore.open(join(base, 'snapshots', String(made)), root);
    if (store === undefined) {
      throw new Error('the git program is needed for these tests');
    }
    let held = true;
    const take = store.take.bind(store);
    store.take = () => (held ? Promise.reject(new Error('held')) : take());
    const changes = new SnapshotChanges([{ root, folder: root, store }], new ReadLedger());
    const write = async (from: string, to: string): Promise<void> => {
      const [before, after] = [Buffer.from(from), Buffer.from(to)];
      expect(await changes.canKeep(file, before)).toBe(true);
      const mark = changes.mark();
      writeFileSync(file, after);
      changes.made({
        real: file,
        folder: root,
        path: 'a.txt',
        before,
        after,
        hashBefore: hashOf(before),
        hashAfter: hashOf(after),
        mark,
      });
    };
    const back = async (turn: string, name: string): Promise<unknown> => {
      changes.begin(name);
      const done = await changes.takeBack({ turns: [turn] });
      changes.end(name);
      return done?.map(({ state, why }) => why ?? state);
    };
    // In memory, taken back inside a turn kept by snapshots, and that taken back.
    changes.begin('memory');
    await write('zero\n', 'memory\n');
    changes.end('memory');
    held = false;
    expect(await back('memory', 'undo')).toEqual(['restored']);
    expect(readFileSync(file, 'utf8')).toBe('zero\n');
    expect(await back('undo', 'redo')).toEqual(['restored']);
    expect(readFileSync(file, 'utf8')).toBe('memory\n');
    // Now the turn that takes back is the one kept in memory.
    changes.begin('snapshots');
    await write('memory\n', 'snapshots\n');
    changes.end('snapshots');
    await changes.files('snapshots');
    held = true;
    expect(await back('snapshots', 'undo again')).toEqual(['restored']);
    expect(readFileSync(file, 'utf8')).toBe('memory\n');
    expect(await back('undo again', 'redo again')).toEqual(['restored']);
    expect(readFileSync(file, 'utf8')).toBe('snapshots\n');
  });
});

describe('what the files of a turn held, to be shown', SLOW, () => {
  /** A side in words: what it held, or that it was not there, or why it is not given. */
  const shown = (side: KeptSide | undefined): string | undefined =>
    side?.state === 'file'
      ? Buffer.from(side.bytes).toString()
      : side?.state === 'unavailable'
        ? side.why
        : side?.state;

  it('is what each held before the turn and when it had ended, whatever came after', async () => {
    const work = await project({ 'a.txt': 'one\n', 'gone.txt': 'gone\n' });
    work.changes.begin('t1');
    await work.run('node change.js');
    // Nothing is told of a turn that still runs.
    expect(await work.changes.sides('t1')).toBeUndefined();
    work.changes.end('t1');
    await work.changes.files('t1');
    work.write('a.txt', 'mine\n');
    work.write('gone.txt', 'mine again\n');

    const kept = await work.changes.sides('t1');
    expect(kept?.more).toBe(0);
    expect(
      kept?.files.map(({ path, before, after }) => [path, shown(before), shown(after)]),
    ).toEqual([
      ['a.txt', 'one\n', 'ONE\n'],
      ['gone.txt', 'gone\n', 'absent'],
      ['made.txt', 'absent', 'made\n'],
    ]);
    const one = await work.changes.sides('t1', { folder: work.root, path: 'made.txt' });
    expect(one?.files.map(({ path }) => path)).toEqual(['made.txt']);
    const other = await work.changes.sides('t1', { folder: work.root, path: 'change.js' });
    expect(other?.files).toEqual([]);
    expect(await work.changes.sides('t9')).toBeUndefined();
    // Looking changed nothing.
    expect(work.text('a.txt')).toBe('mine\n');
  });
});
