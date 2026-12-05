import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Tool } from './agentLoop.js';
import { EDIT_LIMITS, createFileTool, editFileTool } from './editTools.js';
import { ReadLedger, readFileTool } from './fileTools.js';
import { TurnChanges } from './turnChanges.js';
import { Workspace } from './workspace.js';

// What the tools that change files do when the disk fails them in the
// middle, or another program holds a file. The calls to the disk go through
// here, so that a test can make one of them fail at a chosen moment.

type Disk = typeof import('node:fs/promises');

const hooks = vi.hoisted(() => ({
  /** Called in the place of `unlink`, with the real one. */
  unlink: undefined as
    ((real: (path: string) => Promise<void>, path: string) => Promise<void>) | undefined,
  /** Called before a file is opened, with its path and how it is opened. */
  opening: undefined as ((path: string, flags: string) => void) | undefined,
  /** Called in the place of forcing a new file to the disk. */
  sync: undefined as ((path: string) => Promise<void>) | undefined,
  /** Called in the place of writing the content of a new file, with the real writing. */
  write: undefined as
    ((path: string, real: (bytes: Uint8Array) => Promise<void>) => Promise<void>) | undefined,
  /** Called before a name is looked at on the disk, with its path. */
  looking: undefined as ((path: string) => void) | undefined,
  /** Whether closing a file that was opened to be read fails, once it is closed. */
  closeFails: false,
  renames: 0,
}));

vi.mock('node:fs/promises', async (original) => {
  const real = await original<Disk>();
  const mocked = {
    ...real,
    unlink: (path: string) =>
      hooks.unlink === undefined ? real.unlink(path) : hooks.unlink(real.unlink, path),
    rename: (from: string, to: string) => {
      hooks.renames += 1;
      return real.rename(from, to);
    },
    lstat: ((path: string, options?: { bigint: true }) => {
      hooks.looking?.(path);
      return real.lstat(path, options);
    }) as Disk['lstat'],
    open: async (path: string, flags: string, mode?: number) => {
      hooks.opening?.(path, flags);
      const handle = await real.open(path, flags, mode);
      if (hooks.closeFails && flags === 'r') {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          throw new Error('closing failed');
        };
      }
      const sync = hooks.sync;
      if (sync !== undefined && flags === 'wx') {
        handle.sync = () => sync(path);
      }
      const write = hooks.write;
      if (write !== undefined && flags === 'wx') {
        const real = handle.writeFile.bind(handle);
        handle.writeFile = () => write(path, (bytes) => real(bytes));
      }
      return handle;
    },
  };
  return { ...mocked, default: mocked };
});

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
  hooks.unlink = undefined;
  hooks.opening = undefined;
  hooks.sync = undefined;
  hooks.looking = undefined;
  hooks.closeFails = false;
  hooks.write = undefined;
  hooks.renames = 0;
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true });
  }
});

async function project(files: Readonly<Record<string, string>>) {
  const root = await mkdtemp(join(tmpdir(), 'icode-fail-'));
  folders.push(root);
  await mkdir(join(root, 'src'));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(root, ...name.split('/')), content);
  }
  const workspace = await Workspace.open([root]);
  const ledger = new ReadLedger();
  const changes = new TurnChanges(ledger);
  const reader = readFileTool(workspace, ledger);
  const editor = editFileTool(workspace, ledger, changes);
  const creator = createFileTool(workspace, ledger, changes);
  const signal = new AbortController().signal;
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
  const at = (name: string) => join(root, ...name.split('/'));
  return {
    root,
    changes,
    read: async (path: string) => {
      const { delivered } = await reader.run({ path }, signal);
      delivered?.();
    },
    proposeEdit: (path: string, old_text: string, new_text: string) =>
      propose(editor, { path, old_text, new_text }),
    proposeCreate: (path: string, content: string) => propose(creator, { path, content }),
    at,
    text: (name: string) => readFile(at(name), 'utf8'),
  };
}

const held = (): Error => Object.assign(new Error('held'), { code: 'EBUSY' });

describe('taking back a file a turn made, while another program holds it', () => {
  it('tries again, and takes the file away once it is let go', async () => {
    const { root, changes, proposeCreate } = await project({});
    changes.begin('t1');
    await (await proposeCreate('src/new.ts', 'x\n')).apply();
    changes.end('t1');
    let tries = 0;
    hooks.unlink = (real, path) => {
      tries += 1;
      return tries === 1 ? Promise.reject(held()) : real(path);
    };

    expect(await back(changes, 't1')).toEqual([
      { folder: root, path: 'src/new.ts', state: 'removed' },
    ]);
    expect(tries).toBe(2);
    expect(await readdir(join(root, 'src'))).toEqual([]);
  });

  it('never takes away what the person saved while it waited to try again', async () => {
    const { root, changes, proposeCreate, at, text } = await project({});
    changes.begin('t1');
    await (await proposeCreate('src/new.ts', 'x\n')).apply();
    changes.end('t1');
    let tries = 0;
    hooks.unlink = async (real, path) => {
      tries += 1;
      if (tries === 1) {
        // Held for the first try, and saved into before the second.
        await writeFile(at('src/new.ts'), 'mine\n');
        throw held();
      }
      await real(path);
    };

    expect(await back(changes, 't1')).toEqual([
      { folder: root, path: 'src/new.ts', state: 'left', why: 'it was changed since the turn' },
    ]);
    expect(tries).toBe(1);
    expect(await text('src/new.ts')).toBe('mine\n');
    // Changed for good: nothing of it is kept any longer.
    expect(changes.turn).toBe(undefined);
  });
});

describe('taking a turn back when the disk fails part of the way', () => {
  const twoFiles = async () => {
    const made = await project({});
    made.changes.begin('t1');
    await (await made.proposeCreate('src/a.ts', 'x\n')).apply();
    await (await made.proposeCreate('src/b.ts', 'x\n')).apply();
    made.changes.end('t1');
    const kept = made.changes.files('t1');
    if (typeof kept !== 'object') {
      throw new Error('nothing is kept');
    }
    return { ...made, stamp: kept.stamp };
  };

  it('answers for the files before the failure, and keeps the one it failed on', async () => {
    const { root, changes, stamp } = await twoFiles();
    hooks.looking = (path) => {
      if (path.endsWith('b.ts')) {
        throw new Error('the disk failed');
      }
    };

    const done = await changes.undo('t1', stamp, []);

    expect(done).toEqual([
      { folder: root, path: 'src/a.ts', state: 'removed' },
      { folder: root, path: 'src/b.ts', state: 'left', why: 'it could not be taken back for now' },
    ]);
    // The list that was looked at is no longer what is kept: its name counts no more.
    hooks.looking = undefined;
    expect(await changes.undo('t1', stamp, [])).toBe('out-of-date');
    expect(await readdir(join(root, 'src'))).toEqual(['b.ts']);
    // Looked at again, the rest is taken back.
    expect(await back(changes, 't1')).toEqual([
      { folder: root, path: 'src/b.ts', state: 'removed' },
    ]);
  });

  it('is not stopped by a file that was read and then fails to close', async () => {
    const { root, changes, stamp } = await twoFiles();
    hooks.closeFails = true;

    const done = await changes.undo('t1', stamp, []);

    expect(done).toEqual([
      { folder: root, path: 'src/a.ts', state: 'removed' },
      { folder: root, path: 'src/b.ts', state: 'removed' },
    ]);
    expect(await readdir(join(root, 'src'))).toEqual([]);
  });

  it('lets the name of the list go before any file is touched', async () => {
    const { root, changes, stamp } = await twoFiles();
    const unsaved = [
      { folder: root, path: 'src/a.ts' },
      { folder: root, path: 'src/b.ts' },
    ];
    // Nothing leaves the list, and it is still another undo than the one looked at for.
    await changes.undo('t1', stamp, unsaved);

    expect(await changes.undo('t1', stamp, [])).toBe('out-of-date');
    expect(await readdir(join(root, 'src'))).toEqual(['a.ts', 'b.ts']);
  });
});

describe('a change that is made after its turn has ended', () => {
  it('is not counted to the turn that runs by then', async () => {
    const { root, changes, read, proposeEdit, proposeCreate, text } = await project({
      'src/a.ts': 'one\n',
    });
    await read('src/a.ts');
    changes.begin('t1');
    const editing = await proposeEdit('src/a.ts', 'one', 'two');
    const creating = await proposeCreate('src/new.ts', 'x\n');
    changes.end('t1');
    changes.begin('t2');

    expect((await editing.apply()).failed).toBe(undefined);
    expect((await creating.apply()).failed).toBe(undefined);
    changes.end('t2');

    // Made, and of no turn: the next turn cannot take back what it did not do.
    expect(await text('src/a.ts')).toBe('two\n');
    expect(changes.turn).toBe(undefined);
    expect(await back(changes, 't2')).toBe('nothing-kept');
    expect(await readdir(join(root, 'src'))).toEqual(['a.ts', 'new.ts']);
  });

  it('is not counted to a turn that runs under the same name again', async () => {
    const { changes, proposeCreate } = await project({});
    changes.begin('t1');
    const creating = await proposeCreate('src/new.ts', 'x\n');
    changes.end('t1');
    changes.begin('t1');

    await creating.apply();

    expect(changes.turn).toBe(undefined);
  });
});

describe('a new file whose content cannot be written', () => {
  it('is taken away again when it holds nothing of anyone else', async () => {
    const { root, proposeCreate } = await project({});
    hooks.sync = () => Promise.reject(new Error('the disk is full'));

    const outcome = await (await proposeCreate('src/new.ts', 'x\n')).apply();

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe('Not created: the content of src/new.ts could not be written.');
    expect(await readdir(join(root, 'src'))).toEqual([]);
  });

  it('is left when something else was saved into it meanwhile', async () => {
    const { changes, proposeCreate, text } = await project({});
    hooks.sync = async (path) => {
      // As long as what was to be written, and other content.
      await writeFile(path, 'y\n');
      throw new Error('the disk is full');
    };
    changes.begin('t1');

    const outcome = await (await proposeCreate('src/new.ts', 'x\n')).apply();

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'The file src/new.ts was made, and writing its content failed. What it holds is not known.',
    );
    expect(await text('src/new.ts')).toBe('y\n');
    // Not made by the turn, so never taken back by it.
    expect(changes.turn).toBe(undefined);
  });

  it.each([
    ['a first part of what was written', 'first\n'],
    ['nothing', ''],
  ])('is left when the person saved %s into it meanwhile', async (_, saved) => {
    const { proposeCreate, text } = await project({});
    // All of it was written, and then the person saved less.
    hooks.sync = async (path) => {
      await writeFile(path, saved);
      throw new Error('the disk is full');
    };

    const outcome = await (await proposeCreate('src/new.ts', 'first\nsecond\n')).apply();

    expect(outcome.content).toContain('What it holds is not known.');
    expect(await text('src/new.ts')).toBe(saved);
  });

  it('is left when writing stopped part of the way, since what it holds is not known', async () => {
    const { proposeCreate, text } = await project({});
    hooks.write = async (_path, real) => {
      await real(Buffer.from('fir'));
      throw new Error('the disk is full');
    };

    const outcome = await (await proposeCreate('src/new.ts', 'first\n')).apply();

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'The file src/new.ts was made, and writing its content failed. What it holds is not known.',
    );
    expect(await text('src/new.ts')).toBe('fir');
  });

  it('is left when it holds more than was to be written', async () => {
    const { proposeCreate, text } = await project({});
    hooks.sync = async (path) => {
      await writeFile(path, 'x\nand more\n');
      throw new Error('the disk is full');
    };

    const outcome = await (await proposeCreate('src/new.ts', 'x\n')).apply();

    expect(outcome.content).toContain('What it holds is not known.');
    expect(await text('src/new.ts')).toBe('x\nand more\n');
  });
});

describe('the time a change may take', () => {
  it('begins no rename once looking at the file has taken too long', async () => {
    const { read, proposeEdit, text, root } = await project({ 'src/a.ts': 'one\n' });
    await read('src/a.ts');
    const waiting = await proposeEdit('src/a.ts', 'one', 'two');
    const asked = Date.now();
    let late = false;
    vi.spyOn(Date, 'now').mockImplementation(() =>
      late ? asked + EDIT_LIMITS.applyMs + 1 : asked,
    );
    // The file is opened to look at it again, and that is when the time runs out.
    hooks.opening = (_path, flags) => {
      if (flags === 'r') {
        late = true;
      }
    };
    hooks.renames = 0;

    const outcome = await waiting.apply();

    expect(outcome.content).toBe(
      'Not edited: src/a.ts was left as it is, because it could not be made in time.',
    );
    expect(hooks.renames).toBe(0);
    expect(await text('src/a.ts')).toBe('one\n');
    expect(await readdir(join(root, 'src'))).toEqual(['a.ts']);
  });

  it('writes nothing into a new file once opening it has taken too long', async () => {
    const { proposeCreate, root } = await project({});
    const making = await proposeCreate('src/new.ts', 'x\n');
    const asked = Date.now();
    let late = false;
    vi.spyOn(Date, 'now').mockImplementation(() =>
      late ? asked + EDIT_LIMITS.applyMs + 1 : asked,
    );
    hooks.opening = (_path, flags) => {
      if (flags === 'wx') {
        late = true;
      }
    };

    const outcome = await making.apply();

    expect(outcome.failed).toBe(true);
    expect(await readdir(join(root, 'src'))).toEqual([]);
  });
});
