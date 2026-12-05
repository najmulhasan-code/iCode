import type { ProposedChange } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { diffRows, linePieces } from './diffLines';

const CHANGE: ProposedChange = {
  kind: 'edit',
  root: '/work',
  path: 'a.ts',
  line: 5,
  before: ['three', 'four'],
  removed: ['five', 'six'],
  added: ['FIVE'],
  after: ['seven'],
  undoable: true,
  guarded: false,
};

describe('the rows of a change', () => {
  it('number each line as it is in the file, and each new line as it will be', () => {
    expect(diffRows(CHANGE).map((row) => [row.kind, row.number, row.pieces[0]?.text])).toEqual([
      ['context', 3, 'three'],
      ['context', 4, 'four'],
      ['removed', 5, 'five'],
      ['removed', 6, 'six'],
      ['added', 5, 'FIVE'],
      ['context', 7, 'seven'],
    ]);
  });

  it('are the lines of a new file from its first', () => {
    const rows = diffRows({
      ...CHANGE,
      kind: 'create',
      line: 1,
      before: [],
      removed: [],
      added: ['a', ''],
      after: [],
    });
    expect(rows.map((row) => [row.kind, row.number])).toEqual([
      ['added', 1],
      ['added', 2],
    ]);
  });
});

describe('a line with characters that would not be seen', () => {
  it('names each by its number, in its place', () => {
    expect(linePieces('a‮b​')).toEqual([
      { text: 'a', odd: false },
      { text: 'U+202E', odd: true },
      { text: 'b', odd: false },
      { text: 'U+200B', odd: true },
    ]);
    expect(linePieces('\u0007')).toEqual([{ text: 'U+0007', odd: true }]);
  });

  it.each([
    0x00ad, 0x00a0, 0x034f, 0x115f, 0x2000, 0x2028, 0x2029, 0x202f, 0x2066, 0x3000, 0x3164, 0xfe0f,
    0xfff9, 0xe0001, 0xe0101,
  ])('names the character with the number %d', (code) => {
    const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
    expect(linePieces(`a${String.fromCodePoint(code)}b`)).toEqual([
      { text: 'a', odd: false },
      { text: name, odd: true },
      { text: 'b', odd: false },
    ]);
  });

  it('leaves a tab, plain text and an empty line as they are', () => {
    expect(linePieces('\tconst a = "é";')).toEqual([{ text: '\tconst a = "é";', odd: false }]);
    expect(linePieces('')).toEqual([{ text: '', odd: false }]);
  });
});
