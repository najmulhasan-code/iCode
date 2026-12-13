import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isText, nowAt } from './turnReview.js';

const base = mkdtempSync(join(tmpdir(), 'icode-review-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Makes a link, or says the system allows none here (Windows without the right). */
function linked(target: string, path: string, kind: 'file' | 'junction'): boolean {
  try {
    symlinkSync(target, path, kind);
    return true;
  } catch {
    return false;
  }
}

describe('whether bytes read as text', () => {
  it('by a byte order mark, or no zero byte', () => {
    expect(isText(Buffer.from('plain\n'))).toBe(true);
    expect(isText(Buffer.from([0x89, 0x50, 0x00, 0x47]))).toBe(false);
    // UTF-16 holds zero bytes, and is text all the same.
    expect(isText(Buffer.from([0xff, 0xfe, 0x61, 0x00]))).toBe(true);
    expect(isText(Buffer.from([0xef, 0xbb, 0xbf, 0x00]))).toBe(true);
  });
});

describe('what is at a path now', () => {
  const root = join(base, 'work');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, 'src', 'a.txt'), 'one\n');
  writeFileSync(join(outside, 'secret.txt'), 'secret\n');

  it('is a plain file inside the folder, or nothing', async () => {
    expect(await nowAt(root, 'src/a.txt')).toStrictEqual({ state: 'file', size: 4, text: true });
    expect(await nowAt(root, 'src/none.txt')).toStrictEqual({ state: 'absent' });
    expect(await nowAt(root, 'src')).toStrictEqual({
      state: 'unsafe',
      why: 'it is not a plain file',
    });
  });

  it('is never reached through a link to a folder', async () => {
    if (!linked(outside, join(root, 'away'), 'junction')) {
      return;
    }
    expect(await nowAt(root, 'away/secret.txt')).toStrictEqual({
      state: 'unsafe',
      why: 'it is reached through a link or something that is not a folder',
    });
  });

  it('is never a link itself', async () => {
    if (!linked(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file')) {
      return;
    }
    expect(await nowAt(root, 'link.txt')).toStrictEqual({
      state: 'unsafe',
      why: 'it is not a plain file',
    });
  });
});
