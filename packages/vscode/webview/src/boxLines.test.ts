import { describe, expect, it } from 'vitest';
import { bodyOf, outputText, shownText } from './boxLines';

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

describe('what is in a box', () => {
  it('is a new file as it is written, then all of it, numbered as in the file', () => {
    const make = { call: 0, name: 'create_file' };
    expect(bodyOf({ ...make, tail: { from: 40, text: 'let a;\nlet b;' } })).toEqual({
      kind: 'writing',
      from: 40,
      lines: ['let a;', 'let b;'],
      numbered: true,
    });
    const written = { ...make, change: change({ removed: [], added: ['one', 'two'] }) };
    expect(bodyOf(written)).toEqual({
      kind: 'lines',
      label: 'What was written',
      lines: [
        { kind: 'plain', text: 'one', number: 1 },
        { kind: 'plain', text: 'two', number: 2 },
      ],
      end: true,
    });
    // A file that was refused was not written.
    expect(bodyOf({ ...written, state: 'refused' })).toMatchObject({
      label: 'What would have been written',
    });
  });

  it('is what goes and what comes of an edit, between the lines around it', () => {
    const body = bodyOf({ call: 0, name: 'edit_file', change: change({}) });
    expect(body?.kind === 'lines' ? body.lines : undefined).toEqual([
      { kind: 'plain', text: 'above', number: 3 },
      { kind: 'removed', text: 'old', number: 4 },
      { kind: 'added', text: 'new', number: 4 },
      { kind: 'added', text: 'more', number: 5 },
      { kind: 'plain', text: 'below', number: 5 },
    ]);
  });

  it('is worked out once for each change, however often the reply is drawn', () => {
    const note = { call: 0, name: 'edit_file', change: change({}) };
    const lines = (body: ReturnType<typeof bodyOf>) =>
      body?.kind === 'lines' ? body.lines : undefined;
    expect(lines(bodyOf({ ...note, state: 'succeeded' }))).toBe(lines(bodyOf(note)));
  });

  it('is the lines that a read or a search got', () => {
    const got = { call: 0, state: 'succeeded' } as const;
    const read = bodyOf({ ...got, name: 'read_file', output: ' 9\tlet a;\n10\t\n[1 more line]' });
    expect(read?.kind === 'lines' ? read.lines : undefined).toEqual([
      { kind: 'plain', text: 'let a;', number: 9 },
      { kind: 'plain', text: '', number: 10 },
      { kind: 'plain', text: '[1 more line]' },
    ]);
    const found = bodyOf({ ...got, name: 'search_text', output: 'a.ts:1:one' });
    expect(found).toMatchObject({ lines: [{ kind: 'plain', text: 'a.ts:1:one' }], end: false });
  });
});

describe('what a command wrote', () => {
  it('is each line as it was drawn last, and nothing when it is only space', () => {
    expect(outputText('\n\nfetching\n10%\r50%\r90%\n\n')).toBe('fetching\n90%');
    expect(bodyOf({ call: 0, name: 'run_command', output: ' \n' })).toBeUndefined();
    expect(bodyOf({ call: 0, name: 'run_command' })).toBeUndefined();
  });

  it('takes no time to speak of, however much space there is in it', () => {
    const from = performance.now();
    outputText(`a${' '.repeat(200_000)}b${' '.repeat(200_000)}`);
    expect(performance.now() - from).toBeLessThan(500);
  });
});

describe('a line as it is drawn', () => {
  it('is cut when it is very long, and says so', () => {
    expect(shownText('x'.repeat(1000))).toHaveLength(1000);
    expect(shownText('x'.repeat(1200))).toBe(`${'x'.repeat(1000)} [200 more characters]`);
  });
});
