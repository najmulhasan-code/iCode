import { isProposedChange } from '@icode/protocol';
import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Proposal, type Tool, type ToolOutcome, runTurn } from '../loop/agentLoop.js';
import { type ChangeRecorder, EDIT_LIMITS, createFileTool, editFileTool } from './editTools.js';
import { ReadLedger, readFileTool } from './fileTools.js';
import { textMessage } from '../providers/model.js';
import { createScriptedModel } from '../testing/scriptedModel.js';
import { Workspace } from './workspace.js';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await chmod(join(folder, 'src', 'locked.ts'), 0o666).catch(() => undefined);
    // A file may be held for a moment on Windows.
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
const hashOf = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex');
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${String(index + 1)}\n`).join('');

async function project(
  files: Readonly<Record<string, string | Uint8Array>>,
  recorder?: ChangeRecorder,
) {
  const root = await mkdtemp(join(tmpdir(), 'icode-edits-'));
  folders.push(root);
  await mkdir(join(root, 'src'));
  await mkdir(join(root, '.git'));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(root, ...name.split('/')), content);
  }
  const workspace = await Workspace.open([root]);
  const ledger = new ReadLedger();
  const reader = readFileTool(workspace, ledger);
  const editor = editFileTool(workspace, ledger, recorder);
  const creator = createFileTool(workspace, ledger, recorder);
  const signal = new AbortController().signal;
  /** Reads a file as a turn does when the lines reach the model whole. */
  const read = async (input: Record<string, unknown>) => {
    const { delivered } = await reader.run(input, signal);
    delivered?.();
  };
  /** Has a tool work a change out, as the loop does, without making it. */
  const prepare = async (tool: Tool, input: Record<string, unknown>) => {
    const wrong = tool.check?.(input);
    if (wrong !== undefined) {
      return { content: wrong, failed: true } satisfies ToolOutcome;
    }
    if (tool.prepare === undefined) {
      throw new Error('the tool works no change out');
    }
    return tool.prepare(input, signal);
  };
  /** Works a change out and makes it. */
  const make = async (tool: Tool, input: Record<string, unknown>): Promise<ToolOutcome> => {
    const answer = await prepare(tool, input);
    return 'apply' in answer ? answer.apply() : answer;
  };
  const proposal = async (tool: Tool, input: Record<string, unknown>): Promise<Proposal> => {
    const answer = await prepare(tool, input);
    if (!('apply' in answer)) {
      throw new Error(`no change was worked out: ${answer.content}`);
    }
    return answer;
  };
  /** Works out several edits of one file as the one change they are. */
  const proposeEdits = async ([first, ...more]: [
    Record<string, unknown>,
    ...Record<string, unknown>[],
  ]): Promise<Proposal> => {
    const answer = await editor.prepare?.(first, signal, more);
    if (answer === undefined || !('apply' in answer)) {
      throw new Error(`no change was worked out: ${answer?.content ?? ''}`);
    }
    return answer;
  };
  const at = (name: string) => join(root, ...name.split('/'));
  const text = (name: string) => readFile(at(name), 'utf8');
  const receipt = async (name: string) => {
    const located = await workspace.locate(name, 'read');
    return 'real' in located ? ledger.get(located.real) : undefined;
  };
  return {
    root,
    reader,
    read,
    edit: (input: Record<string, unknown>) => make(editor, input),
    create: (input: Record<string, unknown>) => make(creator, input),
    proposeEdit: (input: Record<string, unknown>) => proposal(editor, input),
    proposeEdits,
    proposeCreate: (input: Record<string, unknown>) => proposal(creator, input),
    editor,
    creator,
    at,
    text,
    receipt,
  };
}

describe('edit_file', () => {
  it('replaces the text in the file, and says what was changed', async () => {
    const { read, edit, text, root } = await project({ 'src/a.ts': numbered(9) });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({
      path: 'src/a.ts',
      old_text: 'line 5\n',
      new_text: 'five\nand a half\n',
    });

    expect(outcome).toStrictEqual({
      content:
        'Edited src/a.ts from line 5: 1 line removed, 2 added. You need not read it again to go on editing it.',
      summary: '1 line removed, 2 added',
      changed: { files: [{ path: 'src/a.ts', how: 'edited' }] },
    });
    expect(await text('src/a.ts')).toBe(
      'line 1\nline 2\nline 3\nline 4\nfive\nand a half\nline 6\nline 7\nline 8\nline 9\n',
    );
    expect((await readdir(join(root, 'src'))).sort()).toEqual(['a.ts']);
  });

  it('works out the change as the person is shown it, and writes nothing before it is made', async () => {
    const { read, proposeEdit, text, root } = await project({ 'src/a.ts': numbered(9) });
    await read({ path: 'src/a.ts' });

    const { ask } = await proposeEdit({ path: 'src/a.ts', old_text: 'ne 5', new_text: 'NE 5' });

    expect(ask).toStrictEqual({
      kind: 'edit',
      root,
      path: 'src/a.ts',
      line: 5,
      before: ['line 2', 'line 3', 'line 4'],
      removed: ['line 5'],
      added: ['liNE 5'],
      after: ['line 6', 'line 7', 'line 8'],
      undoable: false,
      guarded: false,
    });
    expect(isProposedChange(ask)).toBe(true);
    expect(await text('src/a.ts')).toBe(numbered(9));
    expect(await readdir(join(root, 'src'))).toEqual(['a.ts']);
  });

  it('gives an answer the loop takes as a change to ask about', async () => {
    const { read, proposeEdit } = await project({ 'src/a.ts': 'one\n' });
    await read({ path: 'src/a.ts' });

    const answer = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect(Object.getPrototypeOf(answer)).toBe(Object.prototype);
    expect(Object.hasOwn(answer, 'apply')).toBe(true);
  });

  it('does not edit a file that was not read', async () => {
    const { edit, text } = await project({ 'src/a.ts': 'one\n' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe('Not edited: read src/a.ts first, with read_file.');
    // What the model is told to do is not for the person.
    expect(outcome.summary).toBe('iCode has to look at the file again first');
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('does not edit a file that was read without its lines reaching the model', async () => {
    const { reader, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await reader.run({ path: 'src/a.ts' }, new AbortController().signal);

    const outcome = await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect(outcome.content).toBe('Not edited: read src/a.ts first, with read_file.');
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('does not edit a file that was changed since it was read', async () => {
    const { read, edit, at, text } = await project({ 'src/a.ts': 'one\n' });
    await read({ path: 'src/a.ts' });
    await writeFile(at('src/a.ts'), 'one\nmine\n');

    const outcome = await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'Not edited: src/a.ts was changed since it was read. Read it again, then make the change.',
    );
    expect(await text('src/a.ts')).toBe('one\nmine\n');
  });

  it('leaves a file as it is that was changed while the change waited to be made', async () => {
    const { read, proposeEdit, at, text, root, receipt } = await project({ 'src/a.ts': 'one\n' });
    await read({ path: 'src/a.ts' });
    const waiting = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });
    await writeFile(at('src/a.ts'), 'one\nmine\n');

    const outcome = await waiting.apply();

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'Not edited: src/a.ts was left as it is, because it was changed by something else in the meantime.',
    );
    expect(await text('src/a.ts')).toBe('one\nmine\n');
    expect(await readdir(join(root, 'src'))).toEqual(['a.ts']);
    expect((await receipt('src/a.ts'))?.hash).toBe(hashOf('one\n'));
  });

  it('says so when the text is not in the file', async () => {
    const { read, edit } = await project({ 'src/a.ts': 'one\n' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'One', new_text: 'two' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain('old_text does not occur in src/a.ts');
  });

  it('does not choose between two places the text is in', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'x = 1\ny = 2\nx = 1\n' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'x = 1', new_text: 'x = 3' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain('old_text occurs more than once in src/a.ts');
    expect(await text('src/a.ts')).toBe('x = 1\ny = 2\nx = 1\n');
  });

  it('finds two places that lie over each other', async () => {
    const { read, edit } = await project({ 'src/a.ts': 'aaa\n' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'aa', new_text: 'b' });

    expect(outcome.content).toContain('occurs more than once');
  });

  it('edits only lines that were given whole', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': numbered(20) });
    await read({ path: 'src/a.ts', start_line: 1, line_count: 5 });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'line 12', new_text: 'twelve' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'Not edited: line 12 of src/a.ts was not read whole. Read lines 12 to 12, then make the change.',
    );
    expect(await text('src/a.ts')).toBe(numbered(20));
  });

  it('counts a line that the change joins to the one before as touched', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': numbered(20) });
    await read({ path: 'src/a.ts', start_line: 1, line_count: 5 });

    // Line 6 would be joined to line 5, and was not shown.
    const joined = await edit({ path: 'src/a.ts', old_text: 'line 5\n', new_text: 'line 5 ' });

    expect(joined.content).toContain('line 6 of src/a.ts was not read whole');
    expect(await text('src/a.ts')).toBe(numbered(20));
  });

  it('edits the last line that was shown, when the line after it stays as it is', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': numbered(20) });
    await read({ path: 'src/a.ts', start_line: 1, line_count: 5 });

    expect(
      (await edit({ path: 'src/a.ts', old_text: 'line 5\n', new_text: 'five\n' })).failed,
    ).toBe(undefined);
    expect((await edit({ path: 'src/a.ts', old_text: 'five', new_text: 'FIVE' })).failed).toBe(
      undefined,
    );
    // Whole lines taken away leave the line after them as it is.
    expect(
      (await edit({ path: 'src/a.ts', old_text: 'line 4\nFIVE\n', new_text: '' })).failed,
    ).toBe(undefined);
    expect(await text('src/a.ts')).toBe(numbered(20).replace('line 4\nline 5\n', ''));
  });

  it('keeps the line ends of the file, however the model writes them', async () => {
    const { read, edit, at } = await project({ 'src/a.ts': 'one\r\ntwo\r\nthree\r\n' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({
      path: 'src/a.ts',
      old_text: 'one\ntwo\n',
      new_text: 'ONE\nTWO\nmore\n',
    });

    expect(outcome.failed).toBe(undefined);
    expect(await readFile(at('src/a.ts'), 'utf8')).toBe('ONE\r\nTWO\r\nmore\r\nthree\r\n');
  });

  it('brings line ends the model wrote for another system to those of the file', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'one\ntwo\n' });
    await read({ path: 'src/a.ts' });

    await edit({ path: 'src/a.ts', old_text: 'one\r\n', new_text: 'ONE\r\nmore\r\n' });

    expect(await text('src/a.ts')).toBe('ONE\nmore\ntwo\n');
  });

  it('does not make a change that is only in how lines end', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'one\ntwo' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'two', new_text: 'two\n' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe('Not edited: the change would leave src/a.ts as it is.');
    expect(await text('src/a.ts')).toBe('one\ntwo');
  });

  it('does not change how a line ends in a file that mixes line ends', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'one\r\ntwo\nthree\n' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'two\n', new_text: 'two\r\n' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain('only in how lines of src/a.ts end');
    expect(await text('src/a.ts')).toBe('one\r\ntwo\nthree\n');
  });

  it('does not start a change in the middle of a line end', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'one\r\ntwo\nthree\n' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: '\ntwo', new_text: '\nTWO' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain('starts in the middle of a line end');
    expect(await text('src/a.ts')).toBe('one\r\ntwo\nthree\n');
  });

  it('keeps the last line end of the file as it was, there or not', async () => {
    const { read, edit, text, proposeEdit } = await project({
      'src/open.ts': 'one\ntwo',
      'src/closed.ts': 'one\ntwo\n',
      'src/dos.ts': 'one\r\ntwo\r\n',
    });
    for (const path of ['src/open.ts', 'src/closed.ts', 'src/dos.ts']) {
      await read({ path });
    }

    const shown = await proposeEdit({ path: 'src/open.ts', old_text: 'two', new_text: 'TWO\n' });
    expect(shown.ask).toMatchObject({ removed: ['two'], added: ['TWO'] });
    await shown.apply();
    await edit({ path: 'src/closed.ts', old_text: 'two\n', new_text: 'TWO' });
    await edit({ path: 'src/dos.ts', old_text: '\ntwo\n', new_text: '\nTWO' });

    expect(await text('src/open.ts')).toBe('one\nTWO');
    expect(await text('src/closed.ts')).toBe('one\nTWO\n');
    expect(await text('src/dos.ts')).toBe('one\r\nTWO\r\n');
  });

  it('edits the last line of a file that does not end with a line end', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'one\ntwo' });
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'two', new_text: 'two\nthree' });

    expect(outcome.failed).toBe(undefined);
    expect(await text('src/a.ts')).toBe('one\ntwo\nthree');
  });

  it('edits only a file that holds text in UTF-8, and no folder', async () => {
    const { read, edit } = await project({ 'src/a.ts': Buffer.of(0x6f, 0xff, 0x6e) });
    await read({ path: 'src/a.ts' });

    const folder = await edit({ path: 'src', old_text: 'o', new_text: 'a' });

    expect(folder.failed).toBe(true);
    expect(folder.content.startsWith('Not edited: ')).toBe(true);
    expect((await edit({ path: 'src/a.ts', old_text: 'o', new_text: 'a' })).failed).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps the rights of the file', async () => {
    const { read, edit, at } = await project({ 'src/run.sh': 'one\n' });
    await chmod(at('src/run.sh'), 0o775);
    await read({ path: 'src/run.sh' });

    await edit({ path: 'src/run.sh', old_text: 'one', new_text: 'two' });

    expect((await stat(at('src/run.sh'))).mode & 0o777).toBe(0o775);
  });

  it('does not make a change it comes to too late', async () => {
    const { read, proposeEdit, proposeCreate, text, root } = await project({ 'src/a.ts': 'one\n' });
    await read({ path: 'src/a.ts' });
    const waiting = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });
    const making = await proposeCreate({ path: 'src/new.ts', content: 'x\n' });
    const asked = Date.now();
    const clock = vi.spyOn(Date, 'now');
    try {
      // Asked for now, and come to after more time than a change may wait.
      clock.mockReturnValueOnce(asked).mockReturnValue(asked + EDIT_LIMITS.applyMs + 1);
      const edited = await waiting.apply();
      clock.mockReset();
      clock.mockReturnValueOnce(asked).mockReturnValue(asked + EDIT_LIMITS.applyMs + 1);
      const created = await making.apply();

      expect(edited.content).toBe(
        'Not edited: src/a.ts was left as it is, because it could not be made in time.',
      );
      expect(created.content).toBe('Not created: src/new.ts could not be made in time.');
    } finally {
      clock.mockRestore();
    }
    expect(await text('src/a.ts')).toBe('one\n');
    expect(await readdir(join(root, 'src'))).toEqual(['a.ts']);
  });

  it('keeps the mark at the start of a file that has one', async () => {
    const withMark = Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), Buffer.from('one\n')]);
    const { read, edit, at, receipt } = await project({ 'src/a.ts': withMark });
    await read({ path: 'src/a.ts' });

    await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    const now = await readFile(at('src/a.ts'));
    expect([...now]).toEqual([0xef, 0xbb, 0xbf, ...Buffer.from('two\n')]);
    expect((await receipt('src/a.ts'))?.hash).toBe(hashOf(now));
  });

  it('writes characters outside the basic plane as they are', async () => {
    const { read, edit, text } = await project({ 'src/a.ts': 'one\n' });
    await read({ path: 'src/a.ts' });

    await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'ein \u{1F600} zwei' });

    expect(await text('src/a.ts')).toBe('ein \u{1F600} zwei\n');
  });

  it('fills an empty file that was read, and no other file from an empty text', async () => {
    const { read, edit, text } = await project({ 'src/empty.ts': '', 'src/a.ts': 'one\n' });
    await read({ path: 'src/empty.ts' });
    await read({ path: 'src/a.ts' });

    const filled = await edit({ path: 'src/empty.ts', old_text: '', new_text: 'first\n' });
    const other = await edit({ path: 'src/a.ts', old_text: '', new_text: 'first\n' });

    expect(filled.failed).toBe(undefined);
    expect(await text('src/empty.ts')).toBe('first\n');
    expect(other.failed).toBe(true);
    expect(other.content).toContain('old_text is empty');
    expect(await text('src/a.ts')).toBe('one\n');
  });

  it('points to create_file for a file that is not there', async () => {
    const { edit } = await project({});

    const outcome = await edit({ path: 'src/new.ts', old_text: 'a', new_text: 'b' });

    expect(outcome.content).toBe(
      'Not edited: there is no file src/new.ts. Use create_file to make a new file.',
    );
  });

  it('does not edit outside the workspace, a file of secrets, or the bookkeeping of the repository', async () => {
    const { edit, text } = await project({ '.env': 'KEY=1\n', '.git/config': '[core]\n' });

    for (const path of ['../outside.ts', '.env', '.git/config']) {
      const outcome = await edit({ path, old_text: 'KEY', new_text: 'key' });
      expect(outcome.failed).toBe(true);
      expect(outcome.content.startsWith('Not edited: ')).toBe(true);
      // Refused for where it is, before it is asked whether it was read.
      expect(outcome.content).not.toContain('read_file');
    }
    expect(await text('.env')).toBe('KEY=1\n');
    expect(await text('.git/config')).toBe('[core]\n');
  });

  it('does not edit a file that has a second name, which would be cut from it', async () => {
    const { read, edit, at, text } = await project({ 'src/a.ts': 'one\n' });
    await link(at('src/a.ts'), at('src/b.ts'));
    await read({ path: 'src/a.ts' });

    const outcome = await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain('has a second name on the disk');
    expect(await text('src/b.ts')).toBe('one\n');
  });

  it('does not edit a file that may not be written', async () => {
    const { read, edit, at, text } = await project({ 'src/locked.ts': 'one\n' });
    await chmod(at('src/locked.ts'), 0o444);
    await read({ path: 'src/locked.ts' });

    const outcome = await edit({ path: 'src/locked.ts', old_text: 'one', new_text: 'two' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe('Not edited: src/locked.ts may not be written.');
    expect(await text('src/locked.ts')).toBe('one\n');
  });

  it('says what is wrong with an input before anything is looked at', async () => {
    const { editor } = await project({});
    const check = (input: Record<string, unknown>) => editor.check?.(input);
    const half = String.fromCharCode(0xd83d);

    expect(check({ path: 'a', old_text: 'x', new_text: 'y' })).toBe(undefined);
    expect(check({ path: '', old_text: 'x', new_text: 'y' })).toContain('path');
    expect(check({ path: 'a', old_text: 1, new_text: 'y' })).toBe('old_text must be a text');
    expect(check({ path: 'a', old_text: 'x' })).toBe('new_text must be a text');
    expect(check({ path: 'a', old_text: 'x', new_text: 'x' })).toContain('are the same');
    expect(check({ path: 'a', old_text: 'x', new_text: 'y\0' })).toContain('new_text holds');
    expect(check({ path: 'a', old_text: `x${half}`, new_text: 'y' })).toBe(
      'old_text holds half of a character',
    );
    expect(check({ path: 'a', old_text: 'x', new_text: `${half}y` })).toBe(
      'new_text holds half of a character',
    );
    expect(check({ path: 'a', old_text: 'x', new_text: '\u{1F600}' })).toBe(undefined);
    expect(check({ path: 'a', old_text: 'x', new_text: 'y\rz' })).toContain('carriage return');
    expect(check({ path: 'a', old_text: 'x\r', new_text: 'y' })).toContain('carriage return');
    expect(check({ path: 'a', old_text: 'x\r\n', new_text: 'y\r\n' })).toBe(undefined);
    expect(check({ path: 'a', old_text: 'x', new_text: 'y', all: true })).toBe(
      'there is no input named all',
    );
    const large = 'y'.repeat(EDIT_LIMITS.maxTextBytes);
    expect(check({ path: 'a', old_text: 'x', new_text: large })).toContain('smaller pieces');
    expect(check({ path: 'a', old_text: 'x', new_text: large.slice(1) })).toBe(undefined);
  });

  it('goes on editing a file without reading it again, on the lines it knows', async () => {
    const { read, edit, text, receipt } = await project({ 'src/a.ts': numbered(20) });
    await read({ path: 'src/a.ts', start_line: 1, line_count: 10 });

    await edit({ path: 'src/a.ts', old_text: 'line 3\n', new_text: 'three\nthree b\nthree c\n' });

    // Lines 1 to 10 were known, and are now lines 1 to 12.
    expect(await receipt('src/a.ts')).toStrictEqual({
      hash: hashOf(await text('src/a.ts')),
      ranges: [[1, 12]],
    });
    expect((await edit({ path: 'src/a.ts', old_text: 'line 10', new_text: 'ten' })).failed).toBe(
      undefined,
    );
    const unseen = await edit({ path: 'src/a.ts', old_text: 'line 11', new_text: 'eleven' });
    expect(unseen.content).toContain('line 13 of src/a.ts was not read whole');
  });

  it('moves the lines it knows up when lines are taken away', async () => {
    const { read, edit, text, receipt } = await project({ 'src/a.ts': numbered(20) });
    await read({ path: 'src/a.ts', start_line: 1, line_count: 4 });
    await read({ path: 'src/a.ts', start_line: 10, line_count: 2 });

    await edit({ path: 'src/a.ts', old_text: 'line 2\nline 3\n', new_text: '' });

    expect(await receipt('src/a.ts')).toStrictEqual({
      hash: hashOf(await text('src/a.ts')),
      ranges: [
        [1, 2],
        [8, 9],
      ],
    });
  });

  it('keeps what it knows after an edit when an older read reaches the model late', async () => {
    const { reader, read, edit, text, receipt } = await project({ 'src/a.ts': 'one\ntwo\n' });
    await read({ path: 'src/a.ts' });
    const older = await reader.run({ path: 'src/a.ts' }, new AbortController().signal);

    await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'ONE' });
    older.delivered?.();

    expect((await receipt('src/a.ts'))?.hash).toBe(hashOf('ONE\ntwo\n'));
    expect((await edit({ path: 'src/a.ts', old_text: 'two', new_text: 'TWO' })).failed).toBe(
      undefined,
    );
    expect(await text('src/a.ts')).toBe('ONE\nTWO\n');
  });

  it('takes a read after an edit as what the file holds now', async () => {
    const { read, edit, at, text } = await project({ 'src/a.ts': 'one\ntwo\n' });
    await read({ path: 'src/a.ts' });
    await edit({ path: 'src/a.ts', old_text: 'one', new_text: 'ONE' });
    await writeFile(at('src/a.ts'), 'mine\ntwo\n');

    expect((await edit({ path: 'src/a.ts', old_text: 'two', new_text: 'TWO' })).failed).toBe(true);
    await read({ path: 'src/a.ts' });
    expect((await edit({ path: 'src/a.ts', old_text: 'two', new_text: 'TWO' })).failed).toBe(
      undefined,
    );
    expect(await text('src/a.ts')).toBe('mine\nTWO\n');
  });

  it('makes one change at a time, so that the second sees what the first wrote', async () => {
    const { read, proposeEdit, text } = await project({ 'src/a.ts': 'one\ntwo\n' });
    await read({ path: 'src/a.ts' });
    const first = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'ONE' });
    const second = await proposeEdit({ path: 'src/a.ts', old_text: 'two', new_text: 'TWO' });

    const outcomes = await Promise.all([first.apply(), second.apply()]);

    expect(outcomes.map((outcome) => outcome.failed)).toEqual([undefined, true]);
    expect(await text('src/a.ts')).toBe('ONE\ntwo\n');
  });

  it('tells what keeps changes what the file held, and says whether it can be undone', async () => {
    const calls: unknown[] = [];
    const recorder: ChangeRecorder = {
      mark: () => undefined,
      canKeep: (real, before) => {
        calls.push(['canKeep', before === undefined ? undefined : Buffer.from(before).toString()]);
        return true;
      },
      made: ({ before, hashBefore, hashAfter }) => {
        calls.push([
          'made',
          before === undefined ? undefined : Buffer.from(before).toString(),
          hashBefore,
          hashAfter,
        ]);
      },
    };
    const { read, proposeEdit } = await project({ 'src/a.ts': 'one\n' }, recorder);
    await read({ path: 'src/a.ts' });

    const waiting = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect((waiting.ask as { undoable: boolean }).undoable).toBe(true);
    expect(calls).toEqual([['canKeep', 'one\n']]);
    await waiting.apply();
    expect(calls).toEqual([
      ['canKeep', 'one\n'],
      ['made', 'one\n', hashOf('one\n'), hashOf('two\n')],
    ]);
  });

  it('tells what keeps changes nothing of a change that was not made', async () => {
    const made: unknown[] = [];
    const recorder: ChangeRecorder = {
      canKeep: () => true,
      mark: () => undefined,
      made: (change) => made.push(change),
    };
    const { read, proposeEdit, at } = await project({ 'src/a.ts': 'one\n' }, recorder);
    await read({ path: 'src/a.ts' });
    const waiting = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });
    await writeFile(at('src/a.ts'), 'mine\n');

    await waiting.apply();

    expect(made).toEqual([]);
  });

  it('leaves the lines around a change out when they are too long to be shown', async () => {
    const long = 'x'.repeat(600_000);
    const { read, proposeEdit } = await project({ 'src/a.ts': `${long}\none\n${long}\n` });
    await read({ path: 'src/a.ts', start_line: 2, line_count: 1 });

    const { ask } = await proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' });

    expect(ask).toMatchObject({ line: 2, before: [], removed: ['one'], added: ['two'], after: [] });
    expect(isProposedChange(ask)).toBe(true);
  });

  it('is one change for several edits, shown whole and written at once', async () => {
    const made: unknown[] = [];
    const recorder: ChangeRecorder = {
      canKeep: () => true,
      mark: () => undefined,
      made: ({ before, hashAfter }) => made.push([Buffer.from(before ?? '').toString(), hashAfter]),
    };
    const before = numbered(30);
    const { read, proposeEdits, edit, text } = await project({ 'src/a.ts': before }, recorder);
    await read({ path: 'src/a.ts' });

    const waiting = await proposeEdits([
      { path: 'src/a.ts', old_text: 'line 20\n', new_text: 'twenty\n' },
      { path: 'src/a.ts', old_text: 'line 2\n', new_text: 'two\nand a half\n' },
      // On a line that came with the edit before it, and on one that has moved.
      { path: 'src/a.ts', old_text: 'half\nline 3\n', new_text: 'bit\nline 3\n' },
      { path: 'src/a.ts', old_text: 'line 24\n', new_text: 'line 24\nnew\n' },
    ]);

    const { ask } = waiting;
    expect(waiting.leftOut).toBeUndefined();
    expect(ask).toMatchObject({
      line: 2,
      before: ['line 1'],
      removed: ['line 2'],
      added: ['two', 'and a bit'],
      after: ['line 3', 'line 4', 'line 5'],
      more: [
        {
          line: 20,
          before: ['line 17', 'line 18', 'line 19'],
          removed: ['line 20'],
          added: ['twenty'],
          after: ['line 21', 'line 22', 'line 23'],
        },
        {
          line: 25,
          before: ['line 24'],
          removed: [],
          added: ['new'],
          after: ['line 25', 'line 26', 'line 27'],
        },
      ],
      edits: 4,
      undoable: true,
    });
    expect(isProposedChange(ask)).toBe(true);
    expect(await text('src/a.ts')).toBe(before);

    expect(await waiting.apply()).toMatchObject({
      content:
        'Edited src/a.ts with 4 edits at once: 2 lines removed, 4 added. You need not read it again to go on editing it.',
    });
    const after = before
      .replace('line 2\n', 'two\nand a bit\n')
      .replace('line 20\n', 'twenty\n')
      .replace('line 24\n', 'line 24\nnew\n');
    expect(await text('src/a.ts')).toBe(after);
    // One change to take back, from what the file held before all of them.
    expect(made).toEqual([[before, hashOf(after)]]);
    // Each line is known, where it is now.
    const next = { path: 'src/a.ts', old_text: 'twenty\nline 21', new_text: '20\n21' };
    expect((await edit(next)).failed).toBeUndefined();
  });

  it('leaves out of several edits those that do not fit, and says which', async () => {
    const { read, proposeEdits, editor, text } = await project({ 'src/a.ts': numbered(9) });
    await read({ path: 'src/a.ts', start_line: 1, line_count: 5 });
    const edit = (old_text: string, new_text: string) => ({ path: 'src/a.ts', old_text, new_text });
    const unknown = edit('nowhere', 'x');
    const unread = edit('line 8', 'eight');

    const waiting = await proposeEdits([
      unknown,
      edit('line 2', 'two'),
      unread,
      edit('line 4', 'four'),
    ]);

    expect(waiting.ask).toMatchObject({ line: 2, more: [{ line: 4 }], edits: 2, left: 2 });
    expect([...(waiting.leftOut ?? [])]).toMatchObject([
      [0, { failed: true, content: expect.stringContaining('does not occur') as string }],
      [
        2,
        {
          failed: true,
          content: expect.stringContaining('line 8 of src/a.ts was not read') as string,
        },
      ],
    ]);
    await waiting.apply();
    expect(await text('src/a.ts')).toBe(
      numbered(9).replace('line 2', 'two').replace('line 4', 'four'),
    );

    // With none that fits there is nothing to ask, and the reason of each is told.
    const none = await editor.prepare?.(unknown, new AbortController().signal, [unread]);
    expect(none).toMatchObject({
      failed: true,
      content: expect.stringMatching(
        /^Edit 1: .*does not occur.*\nEdit 2: .*not read whole/,
      ) as string,
    });
  });

  it('makes none of several edits when the file was changed while they waited', async () => {
    const { read, proposeEdits, at, text } = await project({ 'src/a.ts': numbered(9) });
    await read({ path: 'src/a.ts' });
    const waiting = await proposeEdits([
      { path: 'src/a.ts', old_text: 'line 2', new_text: 'two' },
      { path: 'src/a.ts', old_text: 'line 8', new_text: 'eight' },
    ]);
    await writeFile(at('src/a.ts'), `${numbered(9)}mine\n`);

    expect((await waiting.apply()).failed).toBe(true);
    expect(await text('src/a.ts')).toBe(`${numbered(9)}mine\n`);
  });

  it('makes nothing of edits that take each other back', async () => {
    const { read, editor } = await project({ 'src/a.ts': numbered(9) });
    await read({ path: 'src/a.ts' });
    const there = { path: 'src/a.ts', old_text: 'line 2', new_text: 'two' };
    const back = { path: 'src/a.ts', old_text: 'two', new_text: 'line 2' };
    expect(await editor.prepare?.(there, new AbortController().signal, [back])).toMatchObject({
      failed: true,
      content: 'Not edited: the edits together would leave src/a.ts as it is.',
    });
  });

  it('is made in a turn when the person says yes, and not when the person says no', async () => {
    const { reader, editor, text } = await project({ 'src/a.ts': 'one\n' });
    const turn = (accept: boolean) =>
      runTurn({
        model: createScriptedModel([
          { steps: [{ tool: 'read_file', input: { path: 'src/a.ts' } }] },
          {
            steps: [
              { tool: 'edit_file', input: { path: 'src/a.ts', old_text: 'one', new_text: 'two' } },
            ],
          },
          { steps: [{ text: 'Done.' }] },
        ]),
        tools: [reader, editor],
        messages: [textMessage('user', 'Change it.')],
        signal: new AbortController().signal,
        approve: () => Promise.resolve({ accept }),
      });

    await turn(false);
    expect(await text('src/a.ts')).toBe('one\n');
    await turn(true);
    expect(await text('src/a.ts')).toBe('two\n');
  });
});

describe('a change to a file through which something runs by itself', () => {
  it('is told as one, for an edit and for a new file', async () => {
    const { read, proposeEdit, proposeCreate, root } = await project({ 'src/a.ts': 'one\n' });
    await mkdir(join(root, '.vscode'));
    await writeFile(join(root, '.vscode', 'settings.json'), '{}\n');
    await read({ path: '.vscode/settings.json' });
    await read({ path: 'src/a.ts' });
    const guarded = async (waiting: Promise<Proposal>) =>
      ((await waiting).ask as { guarded: boolean }).guarded;

    expect(
      await guarded(proposeEdit({ path: '.vscode/settings.json', old_text: '{}', new_text: '[]' })),
    ).toBe(true);
    expect(await guarded(proposeCreate({ path: '.vscode/tasks.json', content: '{}' }))).toBe(true);
    expect(await guarded(proposeCreate({ path: 'app.code-workspace', content: '{}' }))).toBe(true);
    expect(await guarded(proposeEdit({ path: 'src/a.ts', old_text: 'one', new_text: 'two' }))).toBe(
      false,
    );
  });
});

describe('create_file', () => {
  it('makes a new file with the content, and says so', async () => {
    const { create, text } = await project({});

    const outcome = await create({ path: 'src/new.ts', content: 'one\ntwo\n' });

    expect(outcome).toStrictEqual({
      content: 'Created src/new.ts with 2 lines. You need not read it to go on editing it.',
      summary: '2 lines',
      changed: { files: [{ path: 'src/new.ts', how: 'made' }] },
    });
    expect(await text('src/new.ts')).toBe('one\ntwo\n');
  });

  it('works out the change as the person is shown it, and makes nothing before', async () => {
    const { proposeCreate, root } = await project({});

    const { ask } = await proposeCreate({ path: 'src/new.ts', content: 'one\ntwo' });

    expect(ask).toStrictEqual({
      kind: 'create',
      root,
      path: 'src/new.ts',
      line: 1,
      before: [],
      removed: [],
      added: ['one', 'two'],
      after: [],
      undoable: false,
      guarded: false,
    });
    expect(isProposedChange(ask)).toBe(true);
    expect(await readdir(join(root, 'src'))).toEqual([]);
  });

  it('shows a file without content as its one empty line', async () => {
    const { proposeCreate, text, receipt } = await project({});

    const waiting = await proposeCreate({ path: 'src/new.ts', content: '' });

    expect((waiting.ask as { added: string[] }).added).toEqual(['']);
    expect(isProposedChange(waiting.ask)).toBe(true);
    expect((await waiting.apply()).content).toContain('with 0 lines');
    expect(await text('src/new.ts')).toBe('');
    expect(await receipt('src/new.ts')).toStrictEqual({ hash: hashOf(''), ranges: [] });
  });

  it('never writes over a file that is there', async () => {
    const { create, text } = await project({ 'src/a.ts': 'mine\n' });

    const outcome = await create({ path: 'src/a.ts', content: 'other\n' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'Not created: src/a.ts is there already. Use edit_file to change it, after reading it.',
    );
    expect(await text('src/a.ts')).toBe('mine\n');
  });

  it('leaves a file as it is that appeared while the change waited to be made', async () => {
    const { proposeCreate, at, text, receipt } = await project({});
    const waiting = await proposeCreate({ path: 'src/new.ts', content: 'other\n' });
    await writeFile(at('src/new.ts'), 'mine\n');

    const outcome = await waiting.apply();

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toBe(
      'Not created: src/new.ts appeared in the meantime, and was left as it is.',
    );
    expect(await text('src/new.ts')).toBe('mine\n');
    expect(await receipt('src/new.ts')).toBe(undefined);
  });

  it('makes a file only in a folder that is there, in the workspace, and not among secrets', async () => {
    const { create, root } = await project({});

    for (const path of ['lib/new.ts', '../outside.ts', '.env', '.git/hooks.ts']) {
      const outcome = await create({ path, content: 'x\n' });
      expect(outcome.failed).toBe(true);
      expect(outcome.content.startsWith('Not created: ')).toBe(true);
    }
    expect((await readdir(root)).sort()).toEqual(['.git', 'src']);
    expect(await readdir(join(root, '.git'))).toEqual([]);
  });

  it('knows every line of the file it made, so that an edit can follow at once', async () => {
    const { create, edit, text, receipt } = await project({});
    await create({ path: 'src/new.ts', content: 'one\ntwo\n' });

    expect(await receipt('src/new.ts')).toStrictEqual({
      hash: hashOf('one\ntwo\n'),
      ranges: [[1, 2]],
    });
    const outcome = await edit({ path: 'src/new.ts', old_text: 'two', new_text: 'TWO' });

    expect(outcome.failed).toBe(undefined);
    expect(await text('src/new.ts')).toBe('one\nTWO\n');
  });

  it('says what is wrong with an input before anything is looked at', async () => {
    const { creator } = await project({});
    const check = (input: Record<string, unknown>) => creator.check?.(input);

    expect(check({ path: 'a', content: '' })).toBe(undefined);
    expect(check({ path: 7, content: '' })).toContain('path');
    expect(check({ path: 'a' })).toBe('content must be a text');
    expect(check({ path: 'a', content: 'x\0' })).toContain('content holds');
    expect(check({ path: 'a', content: String.fromCharCode(0xdc00) })).toBe(
      'content holds half of a character',
    );
    expect(check({ path: 'a', content: 'x', overwrite: true })).toBe(
      'there is no input named overwrite',
    );
    const large = 'y'.repeat(EDIT_LIMITS.maxCreateBytes);
    expect(check({ path: 'a', content: `${large}y` })).toContain('smaller file');
    expect(check({ path: 'a', content: large })).toBe(undefined);
  });

  it('tells what keeps changes that the file was not there before', async () => {
    const calls: unknown[] = [];
    const recorder: ChangeRecorder = {
      mark: () => undefined,
      canKeep: (real, before) => {
        calls.push(['canKeep', before]);
        return true;
      },
      made: ({ before, hashBefore, hashAfter }) => {
        calls.push(['made', before, hashBefore, hashAfter]);
      },
    };
    const { proposeCreate } = await project({}, recorder);

    const waiting = await proposeCreate({ path: 'src/new.ts', content: 'one\n' });
    await waiting.apply();

    expect((waiting.ask as { undoable: boolean }).undoable).toBe(true);
    expect(calls).toEqual([
      ['canKeep', undefined],
      ['made', undefined, undefined, hashOf('one\n')],
    ]);
  });
});
