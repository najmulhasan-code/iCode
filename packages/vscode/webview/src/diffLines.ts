import type { ProposedChange } from '@icode/protocol';

// A change to a file as rows to draw: the lines around it, the lines it
// takes away and the lines it puts in, each with its number in the file.

export interface DiffRow {
  readonly kind: 'context' | 'removed' | 'added';
  /** The number of the line: in the file as it is for a line that stays or goes, as it will be for a line that is put in. */
  readonly number: number;
  readonly pieces: readonly LinePiece[];
}

/** A stretch of a line. `odd` text stands for a character that would not be seen, or that changes how the line reads. */
export interface LinePiece {
  readonly text: string;
  readonly odd: boolean;
}

/**
 * Characters that are drawn as nothing, or that change the direction in
 * which what follows is read, and control characters other than the tab. A
 * line that holds one could read as something other than what is written
 * to the file, so each is shown by its number.
 */
const ODD_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];

function isOdd(code: number): boolean {
  return ODD_RANGES.some(([from, to]) => code >= from && code <= to);
}

/** A line in stretches, with every odd character named by its number. */
export function linePieces(line: string): readonly LinePiece[] {
  const pieces: LinePiece[] = [];
  let plain = '';
  for (const character of line) {
    const code = character.codePointAt(0) ?? 0;
    if (!isOdd(code)) {
      plain += character;
      continue;
    }
    if (plain !== '') {
      pieces.push({ text: plain, odd: false });
      plain = '';
    }
    pieces.push({ text: `U+${code.toString(16).toUpperCase().padStart(4, '0')}`, odd: true });
  }
  if (plain !== '' || pieces.length === 0) {
    pieces.push({ text: plain, odd: false });
  }
  return pieces;
}

/** The rows of a change, from the first line shown to the last. */
export function diffRows(change: ProposedChange): readonly DiffRow[] {
  const rows: DiffRow[] = [];
  const add = (kind: DiffRow['kind'], lines: readonly string[], first: number): void => {
    lines.forEach((line, index) => {
      rows.push({ kind, number: first + index, pieces: linePieces(line) });
    });
  };
  add('context', change.before, change.line - change.before.length);
  add('removed', change.removed, change.line);
  add('added', change.added, change.line);
  add('context', change.after, change.line + change.removed.length);
  return rows;
}
