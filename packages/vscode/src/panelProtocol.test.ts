import { describe, expect, it } from 'vitest';
import { type ReplyPart, textOf, usedTools, withText, withTool } from './panelProtocol';

const start = { call: 0, step: 'start', name: 'read_file', target: 'a.ts' } as const;
const end = { call: 0, step: 'end', name: 'read_file', state: 'succeeded', summary: 'ok' } as const;

describe('the parts of a reply', () => {
  it('grow by text, and begin a new piece of text after a tool request', () => {
    let parts: readonly ReplyPart[] = [];
    parts = withText(parts, 'One ');
    parts = withText(parts, 'two.');
    parts = withTool(parts, start);
    parts = withTool(parts, end);
    parts = withText(parts, 'Three.');

    expect(parts).toEqual([
      { kind: 'text', text: 'One two.' },
      {
        kind: 'tool',
        call: 0,
        name: 'read_file',
        target: 'a.ts',
        state: 'succeeded',
        summary: 'ok',
      },
      { kind: 'text', text: 'Three.' },
    ]);
    expect(textOf(parts)).toBe('One two.\n\nThree.');
    expect(usedTools(parts)).toBe(true);
    expect(usedTools([{ kind: 'text', text: 'x' }])).toBe(false);
  });

  it('take a request once: a second start and an end after the end change nothing', () => {
    const started = withTool([], start);

    expect(withTool(started, { ...start, target: 'b.ts' })).toBe(started);
    const ended = withTool(started, end);
    expect(withTool(ended, { ...end, state: 'failed' })).toBe(ended);
  });

  it('take a request that is never run by its end alone', () => {
    expect(withTool([], { call: 2, step: 'end', name: 'read_file', state: 'refused' })).toEqual([
      { kind: 'tool', call: 2, name: 'read_file', state: 'refused' },
    ]);
  });

  it('change nothing that was given', () => {
    const before: readonly ReplyPart[] = Object.freeze([
      Object.freeze({ kind: 'text', text: 'One' } as const),
    ]);

    expect(withText(before, ' two')).toEqual([{ kind: 'text', text: 'One two' }]);
    expect(before).toEqual([{ kind: 'text', text: 'One' }]);
  });
});

describe('the change of a tool request', () => {
  const change = {
    kind: 'edit',
    root: '/work',
    path: 'a.ts',
    line: 1,
    before: [],
    removed: ['one'],
    added: ['two'],
    after: [],
    undoable: true,
    guarded: false,
  } as const;
  const asked = { call: 0, step: 'change', name: 'edit_file', change, must: false } as const;
  const begun = { call: 0, step: 'start', name: 'edit_file', target: 'a.ts' } as const;
  const made = { call: 0, step: 'end', name: 'edit_file', state: 'succeeded' } as const;

  it('joins its request, whichever of the two is told first', () => {
    const note = { change, waiting: true, must: false };
    const whole = [{ kind: 'tool', call: 0, name: 'edit_file', target: 'a.ts', change: note }];

    expect(withTool(withTool([], begun), { ...asked, waiting: true })).toEqual(whole);
    expect(withTool(withTool([], { ...asked, waiting: true }), begun)).toEqual(whole);
  });

  it('waits no longer once its request has ended, whatever is told late', () => {
    let parts = withTool(withTool([], begun), { ...asked, waiting: true });
    parts = withTool(parts, made);
    expect(parts).toMatchObject([{ state: 'succeeded', change: { waiting: false } }]);

    expect(withTool(parts, { ...asked, waiting: true })).toBe(parts);
  });
});
