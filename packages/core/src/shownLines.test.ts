import { describe, expect, it } from 'vitest';
import { shownLines } from './shownLines.js';

describe('the lines of a tool that the person is shown', () => {
  it('are cut after a whole line, with how many more there were', () => {
    const lines = Array.from({ length: 200 }, (_, at) => `${String(at)} ${'x'.repeat(96)}`);

    const shown = shownLines(lines).split('\n');

    expect(shown[0]).toBe(lines[0]);
    expect(shown.at(-2)).toBe(lines[shown.length - 2]);
    expect(shown.at(-1)).toBe(`[${String(201 - shown.length)} more lines, not shown here]`);
    expect(shown.join('\n').length).toBeLessThan(8100);
  });

  it('are all there when they are few, and the first is there however long it is', () => {
    expect(shownLines(['one', 'two'])).toBe('one\ntwo');
    expect(shownLines(['x'.repeat(9000), 'two'])).toMatch(/^x{9000}\n\[1 more line, not shown/);
  });
});
