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
