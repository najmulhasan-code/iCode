import { describe, expect, it } from 'vitest';
import type { ToolNote } from '../../src/panelProtocol';
import { PEEK_LINES, peekOf } from './peekRows';

const text = (note: ToolNote): (string | undefined)[] | undefined =>
  peekOf(note)?.rows.map(({ pieces }) => pieces.map((piece) => piece.text).join(''));

const change = (more: object) => ({
  waiting: false,
  must: false,
  change: {
    kind: 'edit' as const,
    root: '/work',
    path: 'a.ts',
    line: 4,
    before: ['above'],
    removed: ['old'],
    added: ['new', 'more'],
    after: ['below'],
    undoable: true,
    guarded: false,
    ...more,
  },
});

describe('what is seen of a step', () => {
  it('is the last lines of a new file, numbered as in the file, also once it is written', () => {
    const make = { call: 0, name: 'create_file' };
    const writing = peekOf({ ...make, tail: { from: 40, text: 'let a;\nlet b;' } });
    expect(writing?.rows).toMatchObject([
      { at: 40, number: 40 },
      { at: 41, number: 41 },
    ]);

    const added = Array.from({ length: 200 }, (_, at) => `line ${String(at + 1)}`);
    const written = peekOf({ ...make, change: change({ removed: [], added }) });
    // The same line keeps its place, so nothing jumps when the file is done.
    expect(written?.rows.at(-1)).toMatchObject({ at: 200, number: 200 });
    expect(written?.rows.length).toBeLessThan(PEEK_LINES + 30);
  });

  it('is what goes and what comes of an edit, without the lines around it', () => {
    const note = { call: 0, name: 'edit_file', change: change({}) };

    expect(text(note)).toEqual(['old', 'new', 'more']);
    expect(peekOf(note)?.rows.map((row) => row.kind)).toEqual(['removed', 'added', 'added']);
  });

  it('is the last lines a command wrote, each as it was drawn last', () => {
    const run = { call: 0, name: 'run_command' };

    expect(text({ ...run, output: '\n\nfetching\n10%\r50%\r90%\n\n' })).toEqual([
      'fetching',
      '90%',
    ]);
    expect(peekOf({ ...run, output: ' \n' })).toBeUndefined();
    expect(peekOf(run)).toBeUndefined();
  });

  it('names a character that would not be seen', () => {
    expect(text({ call: 0, name: 'edit_file', tail: { from: 1, text: 'a\u202eb' } })).toEqual([
      'aU+202Eb',
    ]);
  });
});
