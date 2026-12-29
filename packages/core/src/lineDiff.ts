import type { ChangedLine } from '@icode/protocol';

// Which lines differ between two texts, to be counted and shown. The lines
// that stay are found with the shortest way of taking lines out and putting
// lines in (E. W. Myers, "An O(ND) Difference Algorithm and Its
// Variations", 1986).

export const DIFF_LIMITS = {
  /** The most lines a text may have when both texts hold some. */
  maxLines: 200_000,
  /**
   * The most lines of those both texts hold that may be taken out or put in.
   * Past it the work and the memory grow with its square, and no lines are given.
   */
  maxSteps: 2000,
  /** The most comparisons of two lines: a text of few lines that come again and again needs many. */
  maxCompared: 10_000_000,
  /** How many lines around a change are shown with it, on each side. */
  context: 3,
} as const;

/** The lines of a text, each with its line end: a line end that changed is a change. */
export function wholeLines(text: string): string[] {
  const lines = text.split(/(?<=\n)/);
  return text === '' ? [] : lines;
}

/** The lines that stay: the place of each before and after. */
export type Kept = readonly (readonly [before: number, after: number])[];

/** The lines two texts share, in order, or nothing when they are too much work to compare. */
export function keptLines(before: readonly string[], after: readonly string[]): Kept | undefined {
  if (before.length === 0 || after.length === 0) {
    return [];
  }
  if (before.length > DIFF_LIMITS.maxLines || after.length > DIFF_LIMITS.maxLines) {
    return undefined;
  }
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let tail = 0;
  while (
    tail < before.length - start &&
    tail < after.length - start &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const between = keptBetween(
    before.slice(start, before.length - tail),
    after.slice(start, after.length - tail),
  );
  if (between === undefined) {
    return undefined;
  }
  return [
    ...Array.from({ length: start }, (_, at) => [at, at] as const),
    ...between.map(([one, other]) => [one + start, other + start] as const),
    ...Array.from(
      { length: tail },
      (_, at) => [before.length - tail + at, after.length - tail + at] as const,
    ),
  ];
}

function keptBetween(before: readonly string[], after: readonly string[]): Kept | undefined {
  // A line the other text does not hold cannot stay. Left out first, so that
  // a text written anew costs nothing.
  const [inBefore, inAfter] = [new Set(before), new Set(after)];
  const a = [...before.keys()].filter((at) => inAfter.has(before[at] ?? ''));
  const b = [...after.keys()].filter((at) => inBefore.has(after[at] ?? ''));
  // A number for each different line, so that long lines are compared once.
  const numbers = new Map([...inBefore].map((line, at) => [line, at]));
  const lineA = Int32Array.from(a, (at) => numbers.get(before[at] ?? '') ?? -1);
  const lineB = Int32Array.from(b, (at) => numbers.get(after[at] ?? '') ?? -1);
  let compared = 0;
  const same = (x: number, y: number): boolean => {
    compared += 1;
    return x < lineA.length && y < lineB.length && lineA[x] === lineB[y];
  };
  // For each number of steps, how far each diagonal got before that step.
  const reached: Int32Array[] = [];
  const most = Math.min(a.length + b.length, DIFF_LIMITS.maxSteps);
  const middle = most + 1;
  const ends = new Int32Array(2 * most + 3);
  /** Whether the way to a diagonal comes from the one above it: a line is put in, and none taken out. */
  const comesDown = (from: Int32Array, center: number, k: number, steps: number): boolean =>
    k === -steps || (k !== steps && (from[center + k - 1] ?? 0) < (from[center + k + 1] ?? 0));
  for (let steps = 0; steps <= most; steps += 1) {
    if (compared > DIFF_LIMITS.maxCompared) {
      return undefined;
    }
    reached.push(ends.slice(middle - steps, middle + steps + 1));
    for (let k = -steps; k <= steps; k += 2) {
      let x = comesDown(ends, middle, k, steps)
        ? (ends[middle + k + 1] ?? 0)
        : (ends[middle + k - 1] ?? 0) + 1;
      while (same(x, x - k)) {
        x += 1;
      }
      ends[middle + k] = x;
      if (x >= a.length && x - k >= b.length) {
        return walkBack(a, b, reached, comesDown);
      }
    }
  }
  return undefined;
}

/** The lines that stay on the way that was found, from its end to its start. */
function walkBack(
  a: readonly number[],
  b: readonly number[],
  reached: readonly Int32Array[],
  comesDown: (from: Int32Array, center: number, k: number, steps: number) => boolean,
): Kept {
  const kept: [number, number][] = [];
  let [x, y] = [a.length, b.length];
  for (let steps = reached.length - 1; steps >= 0; steps -= 1) {
    const from = reached[steps] ?? new Int32Array(1);
    const k = x - y;
    let [toX, toY] = [0, 0];
    if (steps > 0) {
      const down = comesDown(from, steps, k, steps);
      toX = from[steps + (down ? k + 1 : k - 1)] ?? 0;
      toY = toX - (down ? k + 1 : k - 1);
    }
    while (x > toX && y > toY) {
      x -= 1;
      y -= 1;
      kept.push([a[x] ?? 0, b[y] ?? 0]);
    }
    [x, y] = [toX, toY];
  }
  return kept.reverse();
}

/**
 * The lines that were taken out and put in, in stretches that lie apart,
 * each with a few lines around it, up to a number of lines and characters.
 * `cut` says that there is more than that.
 */
export function shownLines(
  before: readonly string[],
  after: readonly string[],
  kept: Kept,
  most: { readonly lines: number; readonly chars: number },
): { readonly parts: readonly (readonly ChangedLine[])[]; readonly cut: boolean } {
  const rows: { readonly kind: ChangedLine['kind']; readonly at: number }[] = [];
  let [x, y] = [0, 0];
  for (const [toX, toY] of [...kept, [before.length, after.length] as const]) {
    for (; x < toX; x += 1) {
      rows.push({ kind: 'removed', at: x });
    }
    for (; y < toY; y += 1) {
      rows.push({ kind: 'added', at: y });
    }
    if (toX < before.length) {
      // As it is numbered before: a line that stays has two numbers.
      rows.push({ kind: 'context', at: x });
    }
    [x, y] = [toX + 1, toY + 1];
  }
  const near = new Uint8Array(rows.length);
  rows.forEach(({ kind }, at) => {
    if (kind !== 'context') {
      near.fill(1, Math.max(0, at - DIFF_LIMITS.context), at + DIFF_LIMITS.context + 1);
    }
  });
  const parts: ChangedLine[][] = [];
  let [lines, chars] = [0, 0];
  for (const [index, { kind, at }] of rows.entries()) {
    if (near[index] !== 1) {
      continue;
    }
    const text = ((kind === 'added' ? after : before)[at] ?? '').replace(/\r?\n$/, '');
    lines += 1;
    chars += text.length;
    if (lines > most.lines || chars > most.chars) {
      return { parts, cut: true };
    }
    if (index === 0 || near[index - 1] !== 1) {
      parts.push([]);
    }
    parts.at(-1)?.push({ kind, number: at + 1, text });
  }
  return { parts, cut: false };
}
