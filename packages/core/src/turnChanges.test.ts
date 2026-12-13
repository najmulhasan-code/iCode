import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Tool, ToolOutcome } from './agentLoop.js';
import { createFileTool, editFileTool } from './editTools.js';
import { ReadLedger, readFileTool } from './fileTools.js';
import { TurnChanges } from './turnChanges.js';
import { Workspace } from './workspace.js';

/**
 * Takes a turn back as a client does: asks for the files kept of it, then
 * for the turn to be taken back with the name of that list.
 */
const back = (
  changes: TurnChanges,
  turn: string,
  unsaved: readonly { folder: string; path: string }[] = [],
) => {
  const kept = changes.files(turn);
  return changes.undo(turn, typeof kept === 'object' ? kept.stamp : 'none', unsaved);
};

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    // A file may be held for a moment on Windows: tried again for about 1.5 s.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function project(files: Readonly<Record<string, string>>, maxBytes?: number) {
  const root = await mkdtemp(join(tmpdir(), 'icode-undo-'));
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

const states = (done: Awaited<ReturnType<TurnChanges['undo']>>) =>
  typeof done === 'string' ? done : done.map((file) => file.state);

describe('taking the changes of a turn back', () => {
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

    expect(changes.turn).toBe('t1');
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
      { folder: root, path: 'src/a.ts', state: 'left', why: 'it was changed since the turn' },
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
    expect(states(await back(changes, 't1'))).toEqual(['left', 'removed']);
    expect(changes.turn).toBe(undefined);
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
        why: 'it was changed by something else during the turn',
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
    await edit('src/a.ts', 'ONE', 'one!');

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
    // Seen at more than 8 s with every test file running at once: each write
    // here is flushed to disk.
  }, 20_000);

  it('keeps a file it could not put back for now, so that it can be asked for again', async () => {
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
      { folder: root, path: 'src/a.ts', state: 'left', why: 'it cannot be read as it is now' },
      { folder: root, path: 'src/b.ts', state: 'restored' },
    ]);
    expect(changes.turn).toBe('t1');
    await rm(at('src/a.ts'), { recursive: true });
    await writeFile(at('src/a.ts'), 'two\n');

    expect(await back(changes, 't1')).toStrictEqual([
      { folder: root, path: 'src/a.ts', state: 'restored' },
    ]);
    expect(await text('src/a.ts')).toBe('one\n');
    expect(changes.turn).toBe(undefined);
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

  it('lets go of what it keeps when told to', async () => {
    const { changes, read, edit } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();

    changes.drop();

    expect(await back(changes, 't1')).toBe('nothing-kept');
  });

  it('keeps the changes of the last turn that changed files only', async () => {
    const { root, changes, read, edit, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'b\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    // A turn that changes nothing leaves what is kept as it is.
    changes.begin('t2');
    changes.end();
    expect(changes.turn).toBe('t1');
    changes.begin('t3');
    await edit('src/b.ts', 'b', 'B');
    changes.end();

    expect(changes.turn).toBe('t3');
    expect(await back(changes, 't1')).toBe('nothing-kept');
    expect(await back(changes, 't3')).toStrictEqual([
      { folder: root, path: 'src/b.ts', state: 'restored' },
    ]);
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('takes a turn back once', async () => {
    const { changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();

    await back(changes, 't1');

    expect(changes.turn).toBe(undefined);
    expect(await back(changes, 't1')).toBe('nothing-kept');
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('takes nothing back while a turn runs', async () => {
    const { changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');

    expect(await back(changes, 't1')).toBe('running');
    expect(await text('src/a.ts')).toBe('two\n');
    changes.end();
    expect(states(await back(changes, 't1'))).toEqual(['restored']);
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
    expect(changes.turn).toBe(undefined);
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

    expect(await back(changes, 't1')).toBe('nothing-kept');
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

    expect(changes.files('t1')).toMatchObject({
      files: [
        { folder: root, path: 'src/new.ts' },
        { folder: root, path: 'src/a.ts' },
      ],
    });
    expect(changes.files('t0')).toBe('nothing-kept');
    changes.begin('t2');
    expect(changes.files('t1')).toBe('running');
  });

  it('takes nothing back with the name of a list that is no longer what is kept', async () => {
    const { changes, read, edit, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'one\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();
    const looked = changes.files('t1');
    if (typeof looked !== 'object') {
      throw new Error('nothing is kept');
    }
    // The same name is used for a turn again, which changes another file.
    changes.begin('t1');
    await edit('src/b.ts', 'one', 'two');
    changes.end();

    expect(await changes.undo('t1', looked.stamp, [])).toBe('out-of-date');
    expect(await changes.undo('t1', 'none', [])).toBe('out-of-date');
    expect(await text('src/b.ts')).toBe('two\n');
    // Asked for again, the list is the new one, and it is taken back.
    expect(states(await back(changes, 't1'))).toEqual(['restored']);
    expect(await text('src/b.ts')).toBe('one\n');
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('gives the files kept a new name whenever one of them leaves', async () => {
    const { root, changes, read, edit, text } = await project({
      'src/a.ts': 'one\n',
      'src/b.ts': 'one\n',
    });
    await read('src/a.ts');
    await read('src/b.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    await edit('src/b.ts', 'one', 'two');
    changes.end();
    const stamp = (): string => {
      const kept = changes.files('t1');
      if (typeof kept !== 'object') {
        throw new Error('nothing is kept');
      }
      return kept.stamp;
    };
    const first = stamp();
    expect(first).toMatch(/^[0-9a-f]{24}$/);
    // Looked at twice with nothing in between, it is the same list.
    expect(stamp()).toBe(first);

    // One file is left as unsaved, the other is put back and leaves the list.
    const open = [{ folder: root, path: 'src/a.ts' }];
    expect(states(await changes.undo('t1', first, open))).toEqual(['left', 'restored']);

    expect(stamp()).not.toBe(first);
    expect(await changes.undo('t1', first, [])).toBe('out-of-date');
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('takes nothing back when a file named as unsaved is not of the turn', async () => {
    const { root, changes, read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'two');
    changes.end();

    // Named in another way than the list names it: the same file is not found.
    const other = [{ folder: root, path: 'SRC/a.ts' }];
    expect(await back(changes, 't1', other)).toBe('out-of-date');
    expect(await text('src/a.ts')).toBe('two\n');
  });

  it('leaves every file that is open with changes that are not saved, for now', async () => {
    const { root, changes, read, edit, create, text } = await project({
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
    const open = [
      { folder: root, path: 'src/a.ts' },
      { folder: root, path: 'src/new.ts' },
    ];

    const done = await back(changes, 't1', open);

    const why = 'it has unsaved changes in the editor';
    expect(done).toEqual([
      { folder: root, path: 'src/a.ts', state: 'left', why },
      { folder: root, path: 'src/new.ts', state: 'left', why },
      { folder: root, path: 'src/b.ts', state: 'restored' },
    ]);
    expect(await text('src/a.ts')).toBe('two\n');
    expect(await text('src/new.ts')).toBe('x\n');
    // Kept: once they are saved or closed, the turn can be taken back for them.
    expect(changes.files('t1')).toMatchObject({
      files: [{ path: 'src/a.ts' }, { path: 'src/new.ts' }],
    });
    expect(states(await back(changes, 't1'))).toEqual(['restored', 'removed']);
  });
});

describe('what a turn kept in memory, for a review', () => {
  it('gives each file as it was before the turn, and refuses any other', async () => {
    const { root, changes, read, edit, create } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    await create('src/new.ts', 'new\n');
    changes.end();

    const review = changes.review('t1');
    if (typeof review === 'string') {
      throw new Error(review);
    }
    expect(review.files).toStrictEqual([
      { folder: root, path: 'src/a.ts', before: { state: 'file', size: 4, text: true } },
      { folder: root, path: 'src/new.ts', before: { state: 'absent' } },
    ]);
    expect(review.more).toBe(0);
    const before = changes.beforeOf('t1', review.stamp, root, 'src/a.ts');
    expect(Buffer.from(before as Uint8Array).toString()).toBe('one\n');
    expect(changes.beforeOf('t1', review.stamp, root, 'src/other.ts')).toStrictEqual({
      why: 'it is not a file this message changed',
    });
    expect(changes.beforeOf('t1', 'another', root, 'src/a.ts')).toBe('out-of-date');
    expect(changes.beforeOf('t2', review.stamp, root, 'src/a.ts')).toBe('nothing-kept');
  });

  it('says what it held before was not kept, and never that it was not there', async () => {
    const { changes, read, edit } = await project({ 'src/a.ts': 'one\n' }, 2);
    await read('src/a.ts');
    changes.begin('t1');
    await edit('src/a.ts', 'one', 'ONE');
    changes.end();

    const review = changes.review('t1');
    expect(typeof review === 'string' ? review : review.files[0]?.before).toStrictEqual({
      state: 'unavailable',
      why: 'what it held before was too large to keep',
    });
  });
});
