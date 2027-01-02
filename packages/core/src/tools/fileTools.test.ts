import { createHash } from 'node:crypto';
import { MAX_IMAGE_BYTES } from '@icode/protocol';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runTurn } from '../loop/agentLoop.js';
import { READ_LIMITS, ReadLedger, readFileTool } from './fileTools.js';
import { textMessage } from '../providers/model.js';
import { ConversationImages } from '../images/images.js';
import { picture, pictureRef } from '../testing/pictures.js';
import { type ScriptedReply, createScriptedModel } from '../testing/scriptedModel.js';
import { Workspace } from './workspace.js';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) {
    // A file may be held for a moment on Windows.
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
async function project(files: Readonly<Record<string, string | Uint8Array>>) {
  const root = await mkdtemp(join(tmpdir(), 'icode-files-'));
  folders.push(root);
  await mkdir(join(root, 'src'));
  await mkdir(join(root, '.git'));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(root, ...name.split('/')), content);
  }
  const workspace = await Workspace.open([root]);
  const ledger = new ReadLedger();
  const images = new ConversationImages();
  const tool = readFileTool(workspace, ledger, undefined, images);
  /** Runs the tool without telling it that the result reached a model. */
  const ask = (input: Record<string, unknown>) => tool.run(input, new AbortController().signal);
  /** Runs the tool as a turn does when the result goes to the model whole. */
  const read = async (input: Record<string, unknown>) => {
    const { delivered, ...result } = await ask(input);
    delivered?.();
    return result;
  };
  /** Runs the tool in a turn of a model that asks for it once. */
  const inTurn = (
    input: Record<string, unknown>,
    more: Partial<Parameters<typeof runTurn>[0]> = {},
    replies: readonly ScriptedReply[] = [
      { steps: [{ tool: 'read_file', input }] },
      { steps: [{ text: 'Done.' }] },
    ],
  ) =>
    runTurn({
      model: createScriptedModel(replies),
      tools: [tool],
      messages: [textMessage('user', 'Read it.')],
      signal: new AbortController().signal,
      ...more,
    });
  const receipt = async (name: string) => {
    const located = await workspace.locate(name, 'read');
    return 'real' in located ? ledger.get(located.real) : undefined;
  };
  return { root, tool, images, ask, read, inTurn, receipt };
}
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${String(index + 1)}`).join('\n');

describe('read_file', () => {
  it('returns the lines of a file with their numbers, and says how many there are', async () => {
    const { read, receipt } = await project({ 'src/a.ts': 'one\ntwo\r\nthree\n' });

    expect(await read({ path: 'src/a.ts' })).toStrictEqual({
      content: 'src/a.ts, lines 1 to 3 of 3\n1\tone\n2\ttwo\n3\tthree',
      summary: 'lines 1 to 3 of 3',
    });
    expect(await receipt('src/a.ts')).toStrictEqual({
      hash: createHash('sha256').update('one\ntwo\r\nthree\n').digest('hex'),
      ranges: [[1, 3]],
    });
  });

  it('returns the part that was asked for, and says where to go on', async () => {
    const { read } = await project({ 'src/a.ts': numbered(30) });

    const { content } = await read({ path: 'src/a.ts', start_line: 9, line_count: 3 });

    expect(content).toBe(
      'src/a.ts, lines 9 to 11 of 30\n 9\tline 9\n10\tline 10\n11\tline 11\n[More lines follow. Read from line 12 to go on.]',
    );
  });

  it('gives no more lines in one call than a call may, whatever is asked', async () => {
    const { read, receipt } = await project({ 'src/a.ts': numbered(1000) });

    const { content } = await read({ path: 'src/a.ts', line_count: 5000 });

    expect(content.split('\n')[0]).toBe(
      `src/a.ts, lines 1 to ${String(READ_LIMITS.maxLines)} of 1000`,
    );
    expect(content.split('\n')).toHaveLength(READ_LIMITS.maxLines + 2);
    expect(
      content.endsWith(
        `[More lines follow. Read from line ${String(READ_LIMITS.maxLines + 1)} to go on.]`,
      ),
    ).toBe(true);
    expect(await receipt('src/a.ts')).toMatchObject({ ranges: [[1, READ_LIMITS.maxLines]] });
  });

  it('gives no more bytes in one call than a call may, and at least one line', async () => {
    const wide = 'w'.repeat(1500);
    const { read } = await project({
      'src/a.ts': Array.from({ length: 100 }, () => wide).join('\n'),
      'src/b.ts': 'x'.repeat(READ_LIMITS.maxLineChars),
    });

    const { content } = await read({ path: 'src/a.ts' });

    expect(Buffer.byteLength(content)).toBeLessThan(READ_LIMITS.maxBytes + 200);
    expect(content).toContain('[More lines follow. Read from line ');
    expect((await read({ path: 'src/b.ts' })).content.split('\n')[1]).toHaveLength(
      READ_LIMITS.maxLineChars + 2,
    );
  });

  it('cuts a line that is too long, says so, and does not count it as a line given whole', async () => {
    const long = 'y'.repeat(READ_LIMITS.maxLineChars + 500);
    const { read, receipt } = await project({ 'src/a.ts': `short\n${long}\nshort again\n` });

    const { content } = await read({ path: 'src/a.ts' });

    expect(content.split('\n')[2]).toBe(
      `2\t${'y'.repeat(READ_LIMITS.maxLineChars)} [this line was cut: it has ${String(long.length)} characters]`,
    );
    expect(await receipt('src/a.ts')).toMatchObject({
      ranges: [
        [1, 1],
        [3, 3],
      ],
    });
  });

  it('adds up the lines it gave of one version, and starts anew when the file has changed', async () => {
    const { root, read, receipt } = await project({ 'src/a.ts': numbered(30) });

    await read({ path: 'src/a.ts', start_line: 1, line_count: 5 });
    await read({ path: 'src/a.ts', start_line: 6, line_count: 5 });
    await read({ path: 'src/a.ts', start_line: 20, line_count: 2 });
    expect(await receipt('src/a.ts')).toMatchObject({
      ranges: [
        [1, 10],
        [20, 21],
      ],
    });

    await writeFile(join(root, 'src', 'a.ts'), numbered(31));
    await read({ path: 'src/a.ts', start_line: 3, line_count: 1 });
    expect(await receipt('src/a.ts')).toMatchObject({ ranges: [[3, 3]] });
  });

  it('takes every kind of line end as the end of a line', async () => {
    const { read } = await project({ 'src/a.ts': 'one\rtwo\r\nthree\nfour\r' });

    expect((await read({ path: 'src/a.ts' })).content).toBe(
      'src/a.ts, lines 1 to 4 of 4\n1\tone\n2\ttwo\n3\tthree\n4\tfour',
    );
  });

  it('leaves out a byte order mark, and does not cut a character in two', async () => {
    const face = '\u{1f600}';
    const long = `${'y'.repeat(READ_LIMITS.maxLineChars - 1)}${face}tail`;
    const { read } = await project({ 'src/a.ts': `\ufefffirst\n${long}\n` });

    const rows = (await read({ path: 'src/a.ts' })).content.split('\n');

    expect(rows[1]).toBe('1\tfirst');
    expect(rows[2]).toBe(
      `2\t${'y'.repeat(READ_LIMITS.maxLineChars - 1)} [this line was cut: it has ${String(long.length)} characters]`,
    );
  });

  it('says that an empty file is empty', async () => {
    const { read } = await project({ 'src/a.ts': '' });

    expect(await read({ path: 'src/a.ts' })).toStrictEqual({
      content: 'src/a.ts is empty.',
      summary: 'empty',
    });
  });

  it('gives an image file to see, by what it is and whatever its name says', async () => {
    const { read, images, receipt } = await project({ 'src/shot.txt': picture('shot') });
    const image = pictureRef('shot');

    expect(await read({ path: 'src/shot.txt' })).toEqual({
      content: 'src/shot.txt, an image of 800 by 600 pixels.',
      summary: 'image, 800 by 600 pixels',
      images: [image],
    });
    expect(images.dataOf(image.id)).toBe(picture('shot').toString('base64'));
    // Nothing of it was shown that a change of its text could rest on.
    expect(await receipt('src/shot.txt')).toBeUndefined();
  });

  it('says how large an image may be when one is larger', async () => {
    const { read } = await project({
      'src/wide.png': picture('wide', 9000, 10),
      'src/heavy.png': Buffer.concat([picture('heavy'), Buffer.alloc(MAX_IMAGE_BYTES)]),
    });

    for (const path of ['src/wide.png', 'src/heavy.png']) {
      const outcome = await read({ path });
      expect(outcome).toMatchObject({ failed: true });
      expect(outcome.images).toBeUndefined();
      expect(outcome.content).toContain('at most 8000 pixels on a side and 3670016 bytes');
    }
  });

  it.each([
    ['a file that is not there', { path: 'src/none.ts' }, 'there is no file src/none.ts'],
    ['a folder', { path: 'src' }, 'src is a folder'],
    [
      'a line after the last',
      { path: 'src/a.ts', start_line: 4 },
      'has 3 lines, and line 4 was asked for',
    ],
    ['a file that is not text', { path: 'src/image.png' }, 'is not a text file'],
    ['a path outside the workspace', { path: '../x.ts' }, 'the path is outside the workspace'],
    ['a file that usually holds secrets', { path: '.env' }, 'usually holds secrets'],
    ['a file of the repository itself', { path: '.git/config' }, 'nothing inside .git is read'],
    ['a file in another encoding', { path: 'src/latin.txt' }, 'is not text in UTF-8'],
  ])('fails in words for %s, and reads nothing', async (_name, input, said) => {
    const { read, receipt } = await project({
      'src/a.ts': 'one\ntwo\nthree\n',
      'src/image.png': new Uint8Array([137, 80, 78, 71, 0, 0, 1, 2]),
      '.env': 'KEY=secret\n',
      '.git/config': 'KEY=in the address of a remote\n',
      // "KEY=caf" and an e with an accent as one byte, as Latin-1 writes it.
      'src/latin.txt': new Uint8Array([75, 69, 89, 61, 99, 97, 102, 0xe9, 10]),
    });

    const outcome = await read(input);

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain(said);
    // The person is told the same words.
    expect(outcome.summary).toBe(outcome.content);
    // Nothing of what the file holds is in the answer.
    expect(outcome.content).not.toContain('KEY=');
    expect(await receipt(input.path)).toBeUndefined();
  });

  it('does not read a file that is larger than is read at all', async () => {
    const { read } = await project({
      'src/big.txt': new Uint8Array(READ_LIMITS.maxFileBytes + 1).fill(97),
    });

    const outcome = await read({ path: 'src/big.txt' });

    expect(outcome.failed).toBe(true);
    expect(outcome.content).toContain('Use search_text');
  });

  it('checks its input before it runs', async () => {
    const { tool } = await project({});

    expect(tool.check?.({ path: 'a.ts' })).toBeUndefined();
    expect(tool.check?.({ path: 'a.ts', start_line: 2, line_count: 10 })).toBeUndefined();
    expect(tool.check?.({})).toBe('path must be a text that names a file');
    expect(tool.check?.({ path: 7 })).toBe('path must be a text that names a file');
    expect(tool.check?.({ path: 'a.ts', start_line: 0 })).toBe(
      'start_line must be a whole number from 1',
    );
    expect(tool.check?.({ path: 'a.ts', line_count: 1.5 })).toBe(
      'line_count must be a whole number from 1',
    );
    expect(tool.check?.({ path: 'a.ts', encoding: 'latin1' })).toBe(
      'there is no input named encoding',
    );
    expect(tool.changes).toBe(false);
    expect(tool.target?.({ path: 'src/a.ts' })).toBe('src/a.ts');
  });
});

describe('what a conversation is noted to have been shown', () => {
  const text = `${numbered(200)}\n`;
  const hash = createHash('sha256').update(text).digest('hex');

  it('is nothing while the result has not reached the model', async () => {
    const { ask, receipt } = await project({ 'src/a.ts': text });

    const result = await ask({ path: 'src/a.ts' });

    expect(result.content).toContain('lines 1 to 200 of 200');
    expect(await receipt('src/a.ts')).toBeUndefined();
  });

  it('is the lines of a result a turn gave to the model whole', async () => {
    const { inTurn, receipt } = await project({ 'src/a.ts': text });

    await inTurn({ path: 'src/a.ts' });

    expect(await receipt('src/a.ts')).toStrictEqual({ hash, ranges: [[1, 200]] });
  });

  it('is nothing when the turn cut the result to the room of a step', async () => {
    const { inTurn, receipt } = await project({ 'src/a.ts': text });

    const outcome = await inTurn({ path: 'src/a.ts' }, { bounds: { maxStepResultBytes: 1200 } });

    expect(JSON.stringify(outcome.messages)).toContain('[The result was cut here');
    expect(await receipt('src/a.ts')).toBeUndefined();
  });

  it('is nothing when the turn left the result out for want of room', async () => {
    const { inTurn, receipt } = await project({ 'src/a.ts': text });

    const outcome = await inTurn(
      { path: 'src/a.ts' },
      { contextTokens: 3000, bounds: { replyReserveTokens: 500 } },
      [
        {
          steps: [{ tool: 'read_file', input: { path: 'src/a.ts' } }],
          usage: { inputTokens: 2600, outputTokens: 10 },
        },
        { steps: [{ text: 'never asked' }] },
      ],
    );

    expect(JSON.stringify(outcome.messages)).toContain('Its result is left out');
    expect(await receipt('src/a.ts')).toBeUndefined();
  });

  it('is nothing when the reply was stopped while the file was read', async () => {
    const { inTurn, receipt, tool } = await project({ 'src/a.ts': text });
    const stop = new AbortController();
    const run = tool.run.bind(tool);
    tool.run = async (input, signal) => {
      const result = await run(input, signal);
      stop.abort();
      return result;
    };

    const outcome = await inTurn({ path: 'src/a.ts' }, { signal: stop.signal });

    expect(outcome.invocations.map((invocation) => invocation.state)).toEqual(['interrupted']);
    expect(await receipt('src/a.ts')).toBeUndefined();
  });
});
