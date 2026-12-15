import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SAVED_OUTPUT, SavedOutputs } from './savedOutput.js';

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
    await expect.poll(() => readdirSync(join(last ?? '', '..')).length).toBe(SAVED_OUTPUT.keep);
  });

  it('is found only by a name of its form, never by a path', () => {
    const { outputs } = place();

    for (const name of ['command-output:0', 'command-output:1/../x', '../1.txt', '1.txt']) {
      expect(outputs.path(name)).toBeUndefined();
    }
  });
});
