import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ReadLedger, readFileTool } from '../tools/fileTools.js';
import { SAVED_OUTPUT, SavedOutputs, sweepLeft } from './savedOutput.js';
import { Workspace } from '../tools/workspace.js';

const base = mkdtempSync(join(tmpdir(), 'icode-saved-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

/** A folder of its own for the files of one engine. */
function place(): { parent: string; outputs: SavedOutputs } {
  const parent = mkdtempSync(join(base, 'place-'));
  return { parent, outputs: new SavedOutputs(parent) };
}

describe('the whole output of a command', () => {
  it('is not written anywhere when it fits in what is held', async () => {
    const { parent, outputs } = place();
    const saving = outputs.begin(10);
    saving.add(Buffer.from('0123456789'));

    expect(await saving.end()).toBeUndefined();
    expect(readdirSync(parent)).toEqual([]);
  });

  it('is kept whole and in order once it passes what is held, and counted in lines as read_file counts them', async () => {
    const { outputs } = place();
    const saving = outputs.begin(4);
    for (const part of ['one\r\n', 'two\rthr', 'ee\nfour']) {
      saving.add(Buffer.from(part));
    }

    const file = await saving.end();

    expect(file).toEqual({ name: 'command-output:1', lines: 4, cut: false });
    const path = outputs.path('command-output:1');
    expect(path).toBeDefined();
    expect(readFileSync(path ?? '', 'utf8')).toBe('one\r\ntwo\rthree\nfour');
  });

  it('is kept up to its limit, and says that the rest was left out', async () => {
    const { outputs } = place();
    const saving = outputs.begin(4);
    saving.add(Buffer.alloc(SAVED_OUTPUT.maxBytes, 0x61));
    saving.add(Buffer.from('more\n'));

    const file = await saving.end();

    expect(file).toMatchObject({ cut: true });
    expect(readFileSync(outputs.path(file?.name ?? '') ?? '').length).toBe(SAVED_OUTPUT.maxBytes);
  });

  it('lets the oldest go when more are kept than may be', async () => {
    const { outputs } = place();
    for (let one = 0; one <= SAVED_OUTPUT.keep; one += 1) {
      const saving = outputs.begin(1);
      saving.add(Buffer.from('long\n'));
      await saving.end();
    }

    expect(outputs.path('command-output:1')).toBeUndefined();
    const last = outputs.path(`command-output:${String(SAVED_OUTPUT.keep + 1)}`);
    expect(last !== undefined && existsSync(last)).toBe(true);
    // The file let go is removed by itself, a moment later.
    await expect
      .poll(() => readdirSync(join(last ?? '', '..')).length, { timeout: 10_000 })
      .toBe(SAVED_OUTPUT.keep);
  }, 30_000);

  it('is found only by a name of its form, never by a path', () => {
    const { outputs } = place();

    for (const name of ['command-output:0', 'command-output:1/../x', '../1.txt', '1.txt']) {
      expect(outputs.path(name)).toBeUndefined();
    }
  });

  it('is removed, and never named, when the command did not end as a command does', async () => {
    const { parent, outputs } = place();
    const saving = outputs.begin(1);
    saving.add(Buffer.from('long\n'));

    await saving.discard();

    const [folder] = readdirSync(parent);
    expect(readdirSync(join(parent, folder ?? ''))).toEqual([]);
    expect(outputs.path('command-output:1')).toBeUndefined();
  });

  it('is read by read_file even with zero bytes in it, as text in UTF-16 has', async () => {
    const { parent, outputs } = place();
    const saving = outputs.begin(1);
    saving.add(Buffer.from('ok\r\n', 'utf16le'));
    await saving.end();
    const read = readFileTool(await Workspace.open([parent]), new ReadLedger(), outputs);

    const answer = await read.run({ path: 'command-output:1' }, new AbortController().signal);

    expect(answer.content).toBe('command-output:1, lines 1 to 1 of 1\n1\tok');
  });
});

describe('the folders of kept outputs', () => {
  it('that no engine changed for a day are removed, and nothing else', async () => {
    const parent = mkdtempSync(join(base, 'left-'));
    const old = Date.now() / 1000 - 2 * 24 * 60 * 60;
    for (const name of ['icode-output-old', 'icode-output-own', 'other-old']) {
      mkdirSync(join(parent, name));
      utimesSync(join(parent, name), old, old);
    }
    mkdirSync(join(parent, 'icode-output-new'));

    await sweepLeft(parent, join(parent, 'icode-output-own'));

    expect(readdirSync(parent).sort()).toEqual([
      'icode-output-new',
      'icode-output-own',
      'other-old',
    ]);
  });
});
