import { describe, expect, it } from 'vitest';
import { codeOf, foundFiles, outputLines, shownText } from './boxLines';

const change = (more: object) => ({
  waiting: false,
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

describe('the lines of a file in a box', () => {
  it('are those written last, with the number of the first, then all of them', () => {
    const make = { call: 0, name: 'create_file' };
    expect(codeOf(make)).toBeUndefined();
    expect(codeOf({ ...make, tail: { from: 40, text: 'let a;\nlet b;' } })).toEqual({
      from: 40,
      lines: [
        { kind: 'plain', text: 'let a;' },
        { kind: 'plain', text: 'let b;' },
      ],
    });
    const written = change({ kind: 'create', removed: [], added: ['one', 'two'] });
    expect(codeOf({ ...make, change: written })).toEqual({
      from: 1,
      lines: [
        { kind: 'plain', text: 'one' },
        { kind: 'plain', text: 'two' },
      ],
    });
  });

  it('are what goes and what comes of an edit, between the lines around it', () => {
    expect(codeOf({ call: 0, name: 'edit_file', change: change({}) })?.lines).toEqual([
      { kind: 'plain', text: 'above' },
      { kind: 'removed', text: 'old' },
      { kind: 'added', text: 'new' },
      { kind: 'added', text: 'more' },
      { kind: 'plain', text: 'below' },
    ]);
  });

  it('are those of each place of an edit, with what is left out between them named', () => {
    const more = [
      { line: 6, before: [], removed: ['six'], added: [], after: ['seven'] },
      { line: 20, before: ['nineteen'], removed: [], added: ['new'], after: [] },
    ];
    expect(codeOf({ call: 0, name: 'edit_file', change: change({ more }) })?.lines).toEqual([
      { kind: 'gap', text: 'line 3' },
      { kind: 'plain', text: 'above' },
      { kind: 'removed', text: 'old' },
      { kind: 'added', text: 'new' },
      { kind: 'added', text: 'more' },
      { kind: 'plain', text: 'below' },
      // Line 5 is the last that is shown, and 6 follows it.
      { kind: 'removed', text: 'six' },
      { kind: 'plain', text: 'seven' },
      { kind: 'gap', text: 'line 19' },
      { kind: 'plain', text: 'nineteen' },
      { kind: 'added', text: 'new' },
    ]);
  });

  it('are worked out once for each change, however often the reply is drawn', () => {
    const note = { call: 0, name: 'edit_file', change: change({}) };
    expect(codeOf({ ...note, state: 'succeeded' })).toBe(codeOf(note));
  });
});

describe('what a command wrote', () => {
  it('is each line as it was drawn last, and nothing when it is only space', () => {
    expect(outputLines('\n\nfetching\n10%\r50%\r90%\n\n')).toEqual({
      lines: ['fetching', '90%'],
      whole: true,
    });
    expect(outputLines(' \n').lines).toEqual([]);
  });

  it('is not counted as all of it when the engine left some out', () => {
    expect(outputLines('a\n[... output left out here ...]\nb').whole).toBe(false);
  });

  it('takes no time to speak of, however much space there is in it', () => {
    const from = performance.now();
    outputLines(`a${' '.repeat(200_000)}b${' '.repeat(200_000)}`);
    expect(performance.now() - from).toBeLessThan(500);
  });
});

describe('the files a search found', () => {
  const search = { call: 0, name: 'search_text', state: 'succeeded' } as const;

  it('are each named once, with how many of their lines match', () => {
    const output = 'a.ts:1:one\na.ts-2-near\na.ts:9:two\nsrc/b.ts:3:x';
    expect(foundFiles({ ...search, summary: '3 lines in 2 files', output })).toEqual({
      files: [
        { path: 'a.ts', count: 2 },
        { path: 'src/b.ts', count: 1 },
      ],
      others: false,
    });
  });

  it('have no count when some were left out, since it would say too little', () => {
    const output = 'a.ts:1:one\n[40 more lines, not shown here]';
    expect(foundFiles({ ...search, output })).toEqual({ files: [{ path: 'a.ts' }], others: true });
  });
});

describe('a line as it is drawn', () => {
  it('is cut when it is very long, and says so', () => {
    expect(shownText('x'.repeat(1000))).toHaveLength(1000);
    expect(shownText('x'.repeat(1200))).toBe(`${'x'.repeat(1000)} [200 more characters]`);
  });
});
