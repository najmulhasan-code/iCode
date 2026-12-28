import type { ToolNote } from '../../src/panelProtocol';
import { type LinePiece, diffRows, linePieces } from './diffLines';
import { plainOutput } from './toolWords';

// What can be seen of a step while it is the one at work: the last lines of
// the file as the model writes it, of the change it made, or of what the
// command writes.

/** The most lines of a step that are seen at once. */
export const PEEK_LINES = 8;

/** The lines above those that are drawn too, so that a burst of new lines moves up whole. */
const ABOVE = 24;

/** One line of a step. `at` is its place, which stays the same as more lines come. */
export interface PeekRow {
  readonly at: number;
  readonly kind: 'plain' | 'removed' | 'added';
  readonly pieces: readonly LinePiece[];
  /** The number of the line in its file, where it is known. */
  readonly number?: number;
}

export interface Peek {
  /** What the lines are, for a screen reader. */
  readonly label: string;
  readonly rows: readonly PeekRow[];
}

const last = <T>(rows: readonly T[]): readonly T[] => rows.slice(-(PEEK_LINES + ABOVE));

/** The lines a command wrote so far, each as it was drawn last, without the empty ones around them. */
function outputLines(output: string): readonly string[] {
  return (
    plainOutput(output)
      .replace(/^\s*\n/, '')
      .replace(/\s+$/, '')
      .split('\n')
      // A line that a program draws again after a carriage return, such as a
      // bar of progress, shows as it was drawn last.
      .map((line) => line.slice(line.lastIndexOf('\r') + 1))
  );
}

/** What can be seen of a step, or nothing when it has nothing to show. */
export function peekOf(note: ToolNote): Peek | undefined {
  if (note.tail !== undefined) {
    const { from, text } = note.tail;
    const created = note.name === 'create_file';
    return {
      label: 'What is being written',
      rows: last(
        text.split('\n').map((line, index) => ({
          at: from + index,
          kind: 'plain' as const,
          pieces: linePieces(line),
          // The new text of an edit says nothing of its place in the file yet.
          ...(created ? { number: from + index } : {}),
        })),
      ),
    };
  }
  if (note.change !== undefined) {
    const { change } = note.change;
    if (note.name === 'create_file') {
      const from = Math.max(0, change.added.length - PEEK_LINES - ABOVE);
      return change.added.length === 0
        ? undefined
        : {
            label: 'What was written',
            rows: change.added.slice(from).map((line, index) => ({
              at: from + index + 1,
              kind: 'plain' as const,
              pieces: linePieces(line),
              number: from + index + 1,
            })),
          };
    }
    const rows = diffRows(change).flatMap((row) =>
      row.kind === 'context' ? [] : [{ kind: row.kind, pieces: row.pieces, number: row.number }],
    );
    return rows.length === 0
      ? undefined
      : { label: 'What changed', rows: last(rows.map((row, at) => ({ ...row, at }))) };
  }
  if (note.output !== undefined) {
    const lines = outputLines(note.output);
    return lines.length === 1 && lines[0] === ''
      ? undefined
      : {
          label: 'What the command writes',
          rows: last(
            lines.map((line, at) => ({ at, kind: 'plain' as const, pieces: linePieces(line) })),
          ),
        };
  }
  return undefined;
}
