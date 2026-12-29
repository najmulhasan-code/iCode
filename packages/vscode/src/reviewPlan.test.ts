import type { ChatTurnReviewResult, ReviewFile } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { planReview } from './reviewPlan';

const TEXT = { state: 'file', size: 4, text: true } as const;
const ABSENT = { state: 'absent' } as const;
const review = (files: Omit<ReviewFile, 'change'>[], more = 0): ChatTurnReviewResult => ({
  files: files.map((file) => ({ ...file, change: 'edited' })),
  more,
});
const nothingOpen = () => false;

describe('which files a review shows', () => {
  it('shows a changed file on both sides, a made one only now, a removed one only before', () => {
    const plan = planReview(
      review([
        { root: '/w', path: 'a.ts', before: TEXT, now: TEXT },
        { root: '/w', path: 'made.ts', before: ABSENT, now: TEXT },
        { root: '/w', path: 'gone.ts', before: TEXT, now: ABSENT },
      ]),
      nothingOpen,
    );

    expect(plan.rows.map(({ path, before, now }) => ({ path, before, now }))).toEqual([
      { path: 'a.ts', before: 4, now: true },
      { path: 'made.ts', before: undefined, now: true },
      { path: 'gone.ts', before: 4, now: false },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it('names each file it leaves out, with the reason', () => {
    const plan = planReview(
      review(
        [
          {
            root: '/w',
            path: 'lost.ts',
            before: { state: 'unavailable', why: 'not kept' },
            now: TEXT,
          },
          { root: '/w', path: 'link.ts', before: TEXT, now: { state: 'unsafe', why: 'a link' } },
          { root: '/w', path: 'logo.png', before: { ...TEXT, text: false }, now: TEXT },
          { root: '/w', path: 'big.json', before: TEXT, now: { ...TEXT, size: 9 * 1024 * 1024 } },
        ],
        2,
      ),
      nothingOpen,
    );

    expect(plan.rows).toEqual([]);
    expect(plan.skipped).toEqual([
      'lost.ts: not kept',
      'link.ts: a link',
      'logo.png: it is not text',
      'big.json: it is larger than a review shows',
      '2 more files are not shown',
    ]);
  });

  it('counts a file open with unsaved changes as there now', () => {
    const plan = planReview(
      review([{ root: '/w', path: 'gone.ts', before: ABSENT, now: ABSENT }]),
      () => true,
    );

    expect(plan.rows[0]?.now).toBe(true);
  });

  it('names each file with its folder when there are several', () => {
    const plan = planReview(
      review([
        { root: '/one', path: 'a.ts', before: TEXT, now: TEXT },
        { root: '/two', path: 'a.ts', before: TEXT, now: TEXT },
      ]),
      nothingOpen,
    );

    expect(plan.rows.map((row) => row.name)).toEqual(['one: a.ts', 'two: a.ts']);
  });
});
