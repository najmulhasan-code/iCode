import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type KeptSide,
  type KeptSides,
  changeOf,
  changedLinesOf,
  countOf,
  isText,
  nowAt,
} from './turnReview.js';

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

describe('the lines a turn changed in a file', () => {
  const text = (content: string | Uint8Array): KeptSide => ({
    state: 'file',
    bytes: Buffer.from(content),
  });
  const file = (before: KeptSide, after: KeptSide): KeptSides => ({
    folder: '/work',
    path: 'a.ts',
    before,
    after,
  });
  const absent: KeptSide = { state: 'absent' };

  it('are counted, and each is given with its number', () => {
    const edited = file(text('one\ntwo\n'), text('one\nTWO\nthree\n'));
    expect(changeOf(edited)).toBe('edited');
    expect(countOf(edited)).toEqual({ added: 2, removed: 1 });
    expect(changedLinesOf(edited)).toEqual({
      added: 2,
      removed: 1,
      parts: [
        [
          { kind: 'context', number: 1, text: 'one' },
          { kind: 'removed', number: 2, text: 'two' },
          { kind: 'added', number: 2, text: 'TWO' },
          { kind: 'added', number: 3, text: 'three' },
        ],
      ],
    });
  });

  it('are all of a new file, and all of a deleted one', () => {
    const [made, gone] = [file(absent, text('one\ntwo\n')), file(text('one\n'), absent)];
    expect([changeOf(made), countOf(made)]).toEqual(['new', { added: 2, removed: 0 }]);
    expect([changeOf(gone), countOf(gone)]).toEqual(['deleted', { added: 0, removed: 1 }]);
  });

  it('are read in UTF-16 when the file says it is that', () => {
    const utf16 = (content: string) => Buffer.from(`\ufeff${content}`, 'utf16le');
    expect(countOf(file(text(utf16('one\n')), text(utf16('one\ntwo\n'))))).toEqual({
      added: 1,
      removed: 0,
    });
  });

  it('are not given for what is no text or is not kept, with the reason', () => {
    const picture = file(text('one\n'), text(Buffer.from([0x89, 0, 0x47])));
    expect(countOf(picture)).toBeUndefined();
    expect(changedLinesOf(picture)).toEqual({ why: 'it is not text' });
    const lost = file({ state: 'unavailable', why: 'not kept' }, text('one\n'));
    expect(changeOf(lost)).toBe('edited');
    expect(changedLinesOf(lost)).toEqual({ why: 'not kept' });
  });
});
