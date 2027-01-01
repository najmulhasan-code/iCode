import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  realpath,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from '../loop/agentLoop.js';
import { createFileTool, editFileTool, hashOf } from '../tools/editTools.js';
import { ReadLedger, readFileTool } from '../tools/fileTools.js';
import { CHANGED_WHILE_ASKED, GONE, TurnChanges, nameOf } from './turnChanges.js';
import type { KeptSide } from './turnReview.js';
import { Workspace } from '../tools/workspace.js';

/** Takes a turn back inside a turn of its own, as a reply does that the person asked for it. */
const back = async (changes: TurnChanges, turn: string, allowed = false) => {
  changes.begin(`back ${turn}`);
  const done = (await changes.takeBack({ turns: [turn], allowed: () => allowed })) ?? [];
  changes.end(`back ${turn}`);
  return done.map(({ folder, path, state, why }) => ({
    folder,
    path,
    state,
    ...(why === undefined ? {} : { why }),
  }));
};

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    // A file may be held for a moment on Windows: tried again for about 1.5 s.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function project(files: Readonly<Record<string, string>>, maxBytes?: number) {
  // By its real name, as the workspace gives it: the folder for temporary files can be a link.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-undo-')));
  folders.push(root);
  await mkdir(join(root, 'src'));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(root, ...name.split('/')), content);
  }
  const workspace = await Workspace.open([root]);
  const ledger = new ReadLedger();
  const changes = new TurnChanges(ledger, maxBytes);
  const reader = readFileTool(workspace, ledger);
  const editor = editFileTool(workspace, ledger, changes);
  const creator = createFileTool(workspace, ledger, changes);
  const signal = new AbortController().signal;
  const read = async (path: string) => {
    const { delivered } = await reader.run({ path }, signal);
    delivered?.();
  };
  /** Reads a file whose lines reach the model later: the answer says when. */
  const readLate = async (path: string) => (await reader.run({ path }, signal)).delivered;
  const propose = async (tool: Tool, input: Record<string, unknown>) => {
    if (tool.prepare === undefined) {
      throw new Error('the tool works no change out');
    }
    const answer = await tool.prepare(input, signal);
    if (!('apply' in answer)) {
      throw new Error(`no change was worked out: ${answer.content}`);
    }
    return answer;
  };
  // A change that could not be made fails the test here, with its reason,
  // and not later as a file that cannot be put back.
  const make = async (tool: Tool, input: Record<string, unknown>): Promise<ToolOutcome> => {
    const outcome = await (await propose(tool, input)).apply();
    if (outcome.failed === true) {
      throw new Error(`the change was not made: ${outcome.content}`);
    }
    return outcome;
  };
  const at = (name: string) => join(root, ...name.split('/'));
  return {
    root,
    changes,
    read,
    readLate,
    proposeCreate: (path: string, content: string) => propose(creator, { path, content }),
    edit: (path: string, old_text: string, new_text: string) =>
      make(editor, { path, old_text, new_text }),
    proposeEdit: (path: string, old_text: string, new_text: string) =>
      propose(editor, { path, old_text, new_text }),
    create: (path: string, content: string) => make(creator, { path, content }),
    at,
    text: (name: string) => readFile(at(name), 'utf8'),
    receipt: async (name: string) => {
      const located = await workspace.locate(name, 'read');
      return 'real' in located ? ledger.get(located.real) : undefined;
    },
  };
}

const states = (done: Awaited<ReturnType<typeof back>>) => done.map((file) => file.state);

// Each test writes and flushes real files, which can take seconds on a busy machine.
describe('taking the changes of a turn back', { timeout: 20_000 }, () => {
  it('puts every file back to what it held before the turn', async () => {
    const { root, changes, read, edit, create, text } = await project({
      'src/a.ts': 'one\ntwo\n',
      'src/b.ts': 'b\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    await edit('src/a.ts', 'two', 'TWO');
    await edit('src/b.ts', 'b', 'B');
    await create('src/new.ts', 'new\n');
    changes.end();

    const done = await back(changes, 't1');

    expect(done).toStrictEqual([
      { folder: root, path: 'src/a.ts', state: 'restored' },
      { folder: root, path: 'src/b.ts', state: 'restored' },
      { folder: root, path: 'src/new.ts', state: 'removed' },
    ]);
    expect(await text('src/a.ts')).toBe('one\ntwo\n');
    expect(await text('src/b.ts')).toBe('b\n');
    expect((await readdir(join(root, 'src'))).sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('takes back a file the turn made and then edited', async () => {
    const { root, changes, edit, create } = await project({});
    changes.begin('t1');
    await create('src/new.ts', 'one\n');
    await edit('src/new.ts', 'one', 'two');
    changes.end();

    expect(await back(changes, 't1')).toStrictEqual([
      { folder: root, path: 'src/new.ts', state: 'removed' },
    ]);
    expect(await readdir(join(root, 'src'))).toEqual([]);
  });

  it('leaves a file that was changed after the turn, and says so', async () => {
    const { root, changes, read, edit, at, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'b\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    await edit('src/b.ts', 'b', 'B');
    changes.end();
    await writeFile(at('src/a.ts'), 'ONE\nmine\n');

    expect(await back(changes, 't1')).toStrictEqual([
      { folder: root, path: 'src/a.ts', state: 'left', why: 'it was changed since' },
      { folder: root, path: 'src/b.ts', state: 'restored' },
    ]);
    expect(await text('src/a.ts')).toBe('ONE\nmine\n');
    expect(await text('src/b.ts')).toBe('b\n');
  });

  it('leaves a file the turn made that was changed or taken away since', async () => {
    const { changes, create, at, text } = await project({});
    changes.begin('t1');
    await create('src/kept.ts', 'one\n');
    await create('src/gone.ts', 'one\n');
    changes.end();
    await writeFile(at('src/kept.ts'), 'mine\n');
    await rm(at('src/gone.ts'));

    // The file that is gone is as taking it back would leave it.
    expect((await back(changes, 't1')).map((file) => file.why)).toEqual([
      'it was changed since',
      'it already is as it was before',
    ]);
    expect(await text('src/kept.ts')).toBe('mine\n');
  });

  it('leaves a file that something else changed between two changes of the turn', async () => {
    const { root, changes, read, edit, at, text } = await project({ 'src/a.ts': 'one\ntwo\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    // The person changes it, and the model reads it again and goes on.
    await writeFile(at('src/a.ts'), 'ONE\ntwo\nmine\n');
    await read('src/a.ts');
    await edit('src/a.ts', 'two', 'TWO');
    changes.end();

    expect(await back(changes, 't1')).toStrictEqual([
      {
        folder: root,
        path: 'src/a.ts',
        state: 'left',
        // Also a yes of the person could not put it back.
        why: 'something else changed it during that reply, and what it held before is no longer kept',
      },
    ]);
    expect(await text('src/a.ts')).toBe('ONE\nTWO\nmine\n');
  });

  it('says before a change whether it can be taken back', async () => {
    const { changes, read, edit, proposeEdit, at } = await project({ 'src/a.ts': 'one\ntwo\n' });
    await read('src/a.ts');
    const undoable = async (old: string, next: string) =>
      ((await proposeEdit('src/a.ts', old, next)).ask as { undoable: boolean }).undoable;

    // No turn runs: nothing is kept.
    expect(await undoable('one', 'ONE')).toBe(false);
    changes.begin('t1');
    expect(await undoable('one', 'ONE')).toBe(true);
    await edit('src/a.ts', 'one', 'ONE');
    expect(await undoable('two', 'TWO')).toBe(true);
    await writeFile(at('src/a.ts'), 'ONE\ntwo\nmine\n');
    await read('src/a.ts');
    expect(await undoable('two', 'TWO')).toBe(false);
  });

  it('keeps no more than it may, and says which file cannot be taken back', async () => {
    const { root, changes, read, edit, proposeEdit, text } = await project(
      { 'src/small.ts': 'one\n', 'src/large.ts': 'a long line of text\n' },
      10,
    );
    await read('src/small.ts');
    await read('src/large.ts');
    changes.begin('t1');
    await edit('src/small.ts', 'one', 'two');
    const waiting = await proposeEdit('src/large.ts', 'long', 'LONG');
    expect((waiting.ask as { undoable: boolean }).undoable).toBe(false);
    await waiting.apply();
    changes.end();

    expect(await back(changes, 't1')).toStrictEqual([
      { folder: root, path: 'src/small.ts', state: 'restored' },
      {
        folder: root,
        path: 'src/large.ts',
        state: 'left',
        why: 'what it held before was too large to keep',
      },
    ]);
    expect(await text('src/large.ts')).toBe('a LONG line of text\n');
  });

  it('counts what a file held once, however often the turn changes it', async () => {
    const { changes, read, edit, text } = await project(
      { 'src/a.ts': 'one\ntwo\n', 'src/b.ts': 'b\n' },
      10,
    );
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    await edit('src/a.ts', 'two', 'TWO');
    await edit('src/a.ts', 'ONE', 'One');

    await read('src/b.ts');
    await edit('src/b.ts', 'b', 'B');
    changes.end();

    expect(states(await back(changes, 't1'))).toEqual(['restored', 'restored']);
    expect(await text('src/a.ts')).toBe('one\ntwo\n');
  });

  it('gives back the room of a file that can no longer be put back', async () => {
    const { changes, read, edit, at } = await project(
      { 'src/a.ts': 'one\ntwo\n', 'src/b.ts': 'b12345\n' },
      8,
    );
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    await writeFile(at('src/a.ts'), 'ONE\ntwo\nmine\n');
    await read('src/a.ts');
    await edit('src/a.ts', 'two', 'TWO');
    await edit('src/b.ts', 'b', 'B');
    changes.end();

    expect(states(await back(changes, 't1'))).toEqual(['left', 'restored']);
    // Each write here is flushed to disk, which is slow while other test
    // files run.
  });

  it('puts a file back later that it could not put back for now', async () => {
    const { root, changes, read, edit, at, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'b\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    await edit('src/b.ts', 'b', 'B');
    changes.end();
    // Something stands in its place for a moment that is no file.
    await rm(at('src/a.ts'));
    await mkdir(at('src/a.ts'));

    expect(await back(changes, 't1')).toStrictEqual([
      { folder: root, path: 'src/a.ts', state: 'left', why: 'it is a link or not a plain file' },
      { folder: root, path: 'src/b.ts', state: 'restored' },
    ]);
    await rm(at('src/a.ts'), { recursive: true });
    await writeFile(at('src/a.ts'), 'two\n');

    expect(states(await back(changes, 't1'))).toEqual(['restored', 'left']);
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('leaves a file the turn made twice, since something took it away in between', async () => {
    const { changes, create, proposeCreate, at, text } = await project({});
    changes.begin('t1');
    await create('src/new.ts', 'one\n');
    await rm(at('src/new.ts'));
    const again = await proposeCreate('src/new.ts', 'two\n');
    expect((again.ask as { undoable: boolean }).undoable).toBe(false);
    await again.apply();
    changes.end();

    expect(states(await back(changes, 't1'))).toEqual(['left']);
    expect(await text('src/new.ts')).toBe('two\n');
  });

  it('leaves a file that was changed after the turn ended by a change that came late', async () => {
    const { changes, read, edit, proposeEdit, text } = await project({
      'src/a.ts': 'one\ntwo\n',
      'src/b.ts': 'b\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    const late = await proposeEdit('src/a.ts', 'two', 'TWO');
    const other = await proposeEdit('src/b.ts', 'b', 'B');
    changes.end();
    await late.apply();
    await other.apply();

    expect(states(await back(changes, 't1'))).toEqual(['left']);
    expect(await text('src/a.ts')).toBe('ONE\nTWO\n');
    expect(await text('src/b.ts')).toBe('B\n');
  });

  it('notes nothing of a read from before, which reaches the model after', async () => {
    const { changes, read, readLate, edit, receipt } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    const delivered = await readLate('src/a.ts');

    await back(changes, 't1');
    delivered?.();

    expect(await receipt('src/a.ts')).toBe(undefined);
  });

  it('keeps what it knows of a file it left', async () => {
    const { changes, read, edit, at, receipt } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    await writeFile(at('src/a.ts'), 'mine\n');

    await back(changes, 't1');

    expect(await receipt('src/a.ts')).not.toBe(undefined);
  });

  it('keeps the changes of several turns, and takes the latest back first', async () => {
    const { changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1', 'first');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    // A turn that changes nothing leaves what is kept as it is.
    changes.begin('t2', 'nothing');
    changes.end();
    changes.begin('t3', 'second');
    await edit('src/a.ts', 'two', 'three');
    changes.end();
    changes.begin('t4');
    expect(changes.replies().map(({ number, said }) => [number, said])).toEqual([
      [3, 'second'],
      [1, 'first'],
    ]);

    const done = await changes.takeBack({ turns: ['t1', 't3'] });
    changes.end();

    // In any other order the first would find content that is not its own, and be left.
    expect(done?.map(({ state }) => state)).toEqual(['restored', 'restored']);
    expect(await text('src/a.ts')).toBe('one\n');
    // The way back is a change like any other, and is taken back in one step.
    expect(changes.files('t4')).toHaveLength(1);
    await back(changes, 't4');
    expect(await text('src/a.ts')).toBe('three\n');
  });

  it('lets the oldest turns go when there is no room, and never the one that runs', async () => {
    const { changes, read, edit } = await project(
      { 'src/a.ts': 'one\n', 'src/b.ts': 'one\n', 'src/c.ts': 'one\n' },
      9,
    );
    for (const [turn, path] of [
      ['t1', 'src/a.ts'],
      ['t2', 'src/b.ts'],
      ['t3', 'src/c.ts'],
    ] as const) {
      await read(path);
      changes.begin(turn);
      await edit(path, 'one', 'two');
      changes.end();
    }

    expect(changes.replies().map(({ turn }) => turn)).toEqual(['t3', 't2']);
  });

  it('says so of a turn that was let go while a later one was taken back', async () => {
    const { root, changes, read, edit, text } = await project(
      { 'src/a.ts': 'one\n', 'src/b.ts': 'one\n' },
      9,
    );
    for (const [turn, path, to] of [
      ['t1', 'src/a.ts', 'two'],
      ['t2', 'src/b.ts', 'twelve'],
    ] as const) {
      await read(path);
      changes.begin(turn);
      await edit(path, 'one', to);
      changes.end();
    }
    changes.begin('t3');

    expect(await changes.takeBack({ turns: ['t1', 't2'] })).toEqual([
      { folder: root, path: 'src/b.ts', state: 'restored' },
      {
        folder: root,
        path: 'src/a.ts',
        state: 'left',
        why: 'what it held before is no longer kept',
      },
    ]);
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('makes a file again that a turn took away, and never over one that is there', async () => {
    const { changes, create, at, text } = await project({});
    changes.begin('t1');
    await create('src/new.ts', 'x\n');
    changes.end();
    await back(changes, 't1');
    await rm(at('src'), { recursive: true });

    expect(states(await back(changes, 'back t1'))).toEqual(['restored']);
    expect(await text('src/new.ts')).toBe('x\n');
    await writeFile(at('src/new.ts'), 'mine\n');
    expect(states(await back(changes, 'back t1'))).toEqual(['left']);
    expect(await text('src/new.ts')).toBe('mine\n');
  });

  it('takes nothing back when no turn runs, and never the turn that does', async () => {
    const { changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');

    expect(await changes.takeBack({ turns: ['t1'] })).toEqual([]);
    changes.end();
    expect(await changes.takeBack({ turns: ['t1'] })).toBe(undefined);
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('has a file that was put back read again before it is edited', async () => {
    const { changes, read, edit, create, proposeEdit, receipt } = await project({
      'src/a.ts': 'one\n',
    });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    await create('src/new.ts', 'x\n');
    changes.end();

    await back(changes, 't1');

    expect(await receipt('src/a.ts')).toBe(undefined);
    expect(await receipt('src/new.ts')).toBe(undefined);
    await expect(proposeEdit('src/a.ts', 'one', 'three')).rejects.toThrow('read src/a.ts first');
    await read('src/a.ts');
    expect((await edit('src/a.ts', 'one', 'three')).failed).toBe(undefined);
  });

  it('keeps what a file held apart from the bytes the tool goes on to use', async () => {
    const { root, changes, at, text } = await project({ 'src/a.ts': 'two\n' });
    const before = Uint8Array.from(Buffer.from('one\n'));
    changes.begin('t1');
    changes.made({
      real: at('src/a.ts'),
      folder: root,
      path: 'src/a.ts',
      before,
      after: Buffer.from('two\n'),
      hashBefore: createHash('sha256').update('one\n').digest('hex'),
      hashAfter: createHash('sha256').update('two\n').digest('hex'),
      mark: changes.mark(),
    });
    before.fill(0);
    changes.end();

    expect(states(await back(changes, 't1'))).toEqual(['restored']);
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('adds up what the files of a turn held', async () => {
    const { changes, read, edit } = await project(
      { 'src/a.ts': 'one\n', 'src/b.ts': 'one\n', 'src/c.ts': 'one\n' },
      10,
    );
    changes.begin('t1');
    for (const path of ['src/a.ts', 'src/b.ts', 'src/c.ts']) {
      await read(path);
      await edit(path, 'one', 'two');
    }
    changes.end();

    expect(states(await back(changes, 't1'))).toEqual(['restored', 'restored', 'left']);
  });

  it('leaves a file that was there before the turn and is gone now', async () => {
    const { root, changes, read, edit, at } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    await rm(at('src/a.ts'));

    expect(await back(changes, 't1')).toStrictEqual([
      { folder: root, path: 'src/a.ts', state: 'left', why: 'it is no longer there' },
    ]);
  });

  it('is not ended by the end of a turn before it, said late', async () => {
    const { changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    changes.begin('t2');
    changes.end('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end('t2');

    expect(states(await back(changes, 't2'))).toEqual(['restored']);
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('keeps nothing of an earlier turn under a name that is used again', async () => {
    const { changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    changes.begin('t1');
    changes.end();

    expect(await back(changes, 't1')).toEqual([]);
    changes.begin('t1');
    await edit('src/a.ts', 'two', 'three');
    changes.end();
    expect(states(await back(changes, 't1'))).toEqual(['restored']);
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('names the files kept of a turn, in the order they were first changed', async () => {
    const { root, changes, read, edit, create } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await create('src/new.ts', 'x\n');
    await edit('src/a.ts', 'one', 'two');
    changes.end();

    expect(changes.files('t1')).toEqual([
      { folder: root, path: 'src/new.ts' },
      { folder: root, path: 'src/a.ts' },
    ]);
    expect(changes.files('t0')).toEqual([]);
  });

  it('takes a file back that something else changed since only when that is allowed', async () => {
    const { root, changes, read, edit, create, at, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'one\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    await create('src/new.ts', 'x\n');
    await edit('src/b.ts', 'one', 'two');
    changes.end();
    await writeFile(at('src/a.ts'), 'mine\n');
    await writeFile(at('src/new.ts'), 'mine\n');
    await rm(at('src/b.ts'));

    expect(states(await back(changes, 't1'))).toEqual(['left', 'left', 'left']);
    expect(await text('src/a.ts')).toBe('mine\n');
    expect(await back(changes, 't1', true)).toEqual([
      { folder: root, path: 'src/a.ts', state: 'restored' },
      { folder: root, path: 'src/new.ts', state: 'removed' },
      { folder: root, path: 'src/b.ts', state: 'restored' },
    ]);
    expect(await text('src/a.ts')).toBe('one\n');
    // Also what the person had written is kept, and comes back the same way.
    expect(states(await back(changes, 'back t1'))).toEqual(['restored', 'restored', 'removed']);
    expect(await text('src/a.ts')).toBe('mine\n');
    expect(await text('src/new.ts')).toBe('mine\n');
  });

  it('leaves what was saved after the person was asked, whatever they said', async () => {
    const { root, changes, read, edit, at, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'one\n',
    });
    changes.begin('t1');
    for (const path of ['src/a.ts', 'src/b.ts']) {
      await read(path);
      await edit(path, 'one', 'two');
    }
    changes.end();
    await writeFile(at('src/a.ts'), 'seen\n');
    await writeFile(at('src/b.ts'), 'seen\n');
    const seen = new Map(
      ['src/a.ts', 'src/b.ts'].map((path) => [
        nameOf({ folder: root, path }),
        hashOf(Buffer.from('seen\n')),
      ]),
    );
    await writeFile(at('src/a.ts'), 'saved while asked\n');

    changes.begin('t2');
    const done = await changes.takeBack({ turns: ['t1'], allowed: () => true, seen });

    expect(done).toMatchObject([
      { path: 'src/a.ts', state: 'left', why: CHANGED_WHILE_ASKED },
      { path: 'src/b.ts', state: 'restored' },
    ]);
    expect(await text('src/a.ts')).toBe('saved while asked\n');
    expect(await text('src/b.ts')).toBe('one\n');
  });

  it('goes back over several turns on one yes, which counts for what the file held then', async () => {
    const { root, changes, read, edit, at, text } = await project({ 'src/a.ts': 'one\n' });
    for (const [turn, from, to] of [
      ['t1', 'one', 'two'],
      ['t2', 'two', 'three'],
    ] as const) {
      await read('src/a.ts');
      changes.begin(turn);
      await edit('src/a.ts', from, to);
      changes.end();
    }
    await writeFile(at('src/a.ts'), 'mine\n');
    const seen = new Map([
      [nameOf({ folder: root, path: 'src/a.ts' }), hashOf(Buffer.from('mine\n'))],
    ]);

    changes.begin('t3');
    await changes.takeBack({ turns: ['t1', 't2'], allowed: () => true, seen });

    expect(await text('src/a.ts')).toBe('one\n');
  });

  it.each([
    ['the file was there', false],
    ['the file was taken away', true],
  ])('never writes through a folder that became a link since: %s', async (_, gone) => {
    const { root, changes, read, edit, at } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    const outside = await mkdtemp(join(tmpdir(), 'icode-outside-'));
    folders.push(outside);
    await rm(at('src'), { recursive: true });
    await symlink(outside, join(root, 'src'), 'junction');
    if (!gone) {
      await writeFile(join(outside, 'a.ts'), 'two\n');
    }

    expect(await back(changes, 't1', true)).toMatchObject([
      { state: 'left', why: 'a link or a file stands where a folder was' },
    ]);
    expect(await readdir(outside)).toEqual(gone ? [] : ['a.ts']);
    if (!gone) {
      expect(await readFile(join(outside, 'a.ts'), 'utf8')).toBe('two\n');
    }
  });

  it.runIf(process.platform !== 'win32')('never writes to a file that became a link', async () => {
    const { changes, read, edit, at } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    await rename(at('src/a.ts'), at('src/real.ts'));
    await symlink(at('src/real.ts'), at('src/a.ts'));

    expect(await back(changes, 't1', true)).toMatchObject([{ state: 'left' }]);
    expect(await readFile(at('src/real.ts'), 'utf8')).toBe('two\n');
  });

  it('makes the folder of a file again that was taken away with it', async () => {
    const { changes, read, edit, at, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    await rm(at('src'), { recursive: true });

    expect(await back(changes, 't1')).toMatchObject([{ why: GONE }]);
    expect(states(await back(changes, 't1', true))).toEqual(['restored']);
    expect(await text('src/a.ts')).toBe('one\n');
  });
});

describe('what the files of a turn held, to be shown', { timeout: 20_000 }, () => {
  it('is what each held before the turn, and after it while the file still holds it', async () => {
    const { root, changes, read, edit, create, at } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'b\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/b.ts', 'b', 'B');
    await edit('src/a.ts', 'one', 'two');
    await create('src/new.ts', 'new\n');
    expect(await changes.sides('t1')).toBeUndefined();
    changes.end('t1');
    await writeFile(at('src/b.ts'), 'mine\n');

    const kept = await changes.sides('t1');
    const shown = (side: KeptSide) =>
      side.state === 'file' ? Buffer.from(side.bytes).toString() : side;
    expect(kept?.more).toBe(0);
    expect(
      kept?.files.map(({ folder, path, before, after }) => [
        folder,
        path,
        shown(before),
        shown(after),
      ]),
    ).toEqual([
      [root, 'src/a.ts', 'one\n', 'two\n'],
      [root, 'src/b.ts', 'b\n', { state: 'unavailable', why: 'it was changed since' }],
      [root, 'src/new.ts', { state: 'absent' }, 'new\n'],
    ]);
    expect(
      (await changes.sides('t1', { folder: root, path: 'src/new.ts' }))?.files.map(
        ({ path }) => path,
      ),
    ).toEqual(['src/new.ts']);
    expect(await changes.sides('t2')).toBeUndefined();
  });
});
