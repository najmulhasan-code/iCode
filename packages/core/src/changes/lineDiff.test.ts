import { describe, expect, it } from 'vitest';
import { DIFF_LIMITS, keptLines, shownLines, wholeLines } from './lineDiff.js';

const ALL = { lines: 10_000, chars: 1_000_000 };

/** The lines of two texts that are shown, one text for each stretch. */
function shown(before: string, after: string, most = ALL) {
  const [old, now] = [wholeLines(before), wholeLines(after)];
  const kept = keptLines(old, now);
  if (kept === undefined) {
    throw new Error('the texts can be compared');
  }
  const { parts, cut } = shownLines(old, now, kept, most);
  const mark = { context: ' ', removed: '-', added: '+' };
  return {
    removed: old.length - kept.length,
    added: now.length - kept.length,
    cut,
    parts: parts.map((part) =>
      part.map(({ kind, number, text }) => `${mark[kind]}${String(number)} ${text}`),
    ),
  };
}

const numbered = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, at) => `line ${String(from + at)}\n`);

describe('the lines that differ between two texts', () => {
  it('are shown in stretches, with their numbers and the lines around them', () => {
    const before = numbered(1, 20);
    const after = [...before];
    after.splice(16, 1);
    after.splice(4, 1, 'new a\n', 'new b\n');

    expect(shown(before.join(''), after.join(''))).toEqual({
      removed: 2,
      added: 2,
      cut: false,
      parts: [
        [
          ' 2 line 2',
          ' 3 line 3',
          ' 4 line 4',
          '-5 line 5',
          '+5 new a',
          '+6 new b',
          ' 6 line 6',
          ' 7 line 7',
          ' 8 line 8',
        ],
        [
          ' 14 line 14',
          ' 15 line 15',
          ' 16 line 16',
          '-17 line 17',
          ' 18 line 18',
          ' 19 line 19',
          ' 20 line 20',
        ],
      ],
    });
  });

  it('are all of them for a new, a deleted and an emptied file, and none for the same text', () => {
    expect(shown('', 'a\nb\n')).toMatchObject({ added: 2, removed: 0, parts: [['+1 a', '+2 b']] });
    expect(shown('a\nb', '')).toMatchObject({ added: 0, removed: 2, parts: [['-1 a', '-2 b']] });
    expect(shown('a\n', 'a\n')).toEqual({ added: 0, removed: 0, cut: false, parts: [] });
  });

  it('count a line end that changed', () => {
    expect(shown('a\nb\n', 'a\r\nb\n')).toMatchObject({ added: 1, removed: 1 });
    expect(shown('a\n', 'a')).toMatchObject({ added: 1, removed: 1 });
  });

  it('are not looked for without end in a long text of few different lines', () => {
    const lines = (count: number, step: number): string[] =>
      Array.from({ length: count }, (_, at) => `${'ab'[Math.floor(at / step) % 2] ?? ''}\n`);

    expect(keptLines(lines(150_000, 1), lines(148_000, 3))).toBeUndefined();
  });

  it('are the fewest there can be, and lead from the one text to the other', () => {
    // A small generator with a fixed start, so that a failure comes again.
    let seed = 7;
    const next = (below: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * below);
    };
    for (let round = 0; round < 300; round += 1) {
      const text = (): string[] =>
        Array.from({ length: next(12) }, () => `${String.fromCharCode(97 + next(4))}\n`);
      const [before, after] = [text(), text()];
      const kept = keptLines(before, after) ?? [];
      // The longest run of lines the two share, worked out the slow way.
      const best = before.reduceRight<number[]>(
        (below, line) =>
          after.reduceRight<number[]>(
            (row, other, at) => {
              row[at] =
                line === other
                  ? 1 + (below[at + 1] ?? 0)
                  : Math.max(row[at + 1] ?? 0, below[at] ?? 0);
              return row;
            },
            Array.from({ length: after.length + 1 }, () => 0),
          ),
        Array.from({ length: after.length + 1 }, () => 0),
      )[0];
      expect(kept.length).toBe(best);
      kept.forEach(([x, y], at) => {
        expect(before[x]).toBe(after[y]);
        const [px, py] = kept[at - 1] ?? [-1, -1];
        expect(x > px && y > py).toBe(true);
      });
    }
  });

  it('stop where there is no more room, and say so', () => {
    const { parts, cut } = shown('', numbered(1, 10).join(''), { lines: 4, chars: 1000 });
    expect([parts[0]?.length, cut]).toEqual([4, true]);
    expect(shown('', 'a line that is long\n', { lines: 4, chars: 5 })).toMatchObject({
      parts: [],
      cut: true,
    });
  });

  it('are not worked out for texts that share very many lines in another order', () => {
    const many = numbered(1, DIFF_LIMITS.maxSteps * 2);

    expect(keptLines(many, [...many].reverse())).toBeUndefined();
    // A text written anew shares none, however long it is.
    expect(
      keptLines(
        many,
        many.map((line) => `other ${line}`),
      ),
    ).toEqual([]);
  });
});
