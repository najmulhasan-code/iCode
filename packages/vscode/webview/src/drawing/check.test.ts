import { expect, it, vi } from 'vitest';
import { problemsOf } from './check';
import type { Result } from './messages';

// What came of each picture is given here in the place of a frame that draws.
const results: Record<string, Result> = {
  fine: { drawn: { markup: '', css: '', width: 9, height: 9, leastScale: 1, ground: 'red' } },
  wrong: { notDrawn: { why: 'unexpected "("', line: 2 } },
  empty: { notDrawn: { why: 'the picture is empty' } },
  here: { notDrawn: { why: 'no pictures in this window', textIsFine: true } },
};
vi.mock('./look', () => ({ currentLook: () => ({}) }));
vi.mock('./workroom', () => ({
  widthInUse: () => 320,
  drawPicture: (_kind: string, text: string) => Promise.resolve(results[text]),
}));

it('tells of the drawings whose text is at fault, each by its place', async () => {
  const drawings = ['fine', 'wrong', 'here', 'empty'].map((text) => {
    return { kind: 'mermaid', text } as const;
  });

  expect(await problemsOf(drawings)).toEqual([
    { drawing: 1, problem: 'unexpected "("', line: 2 },
    { drawing: 3, problem: 'the picture is empty' },
  ]);
});
