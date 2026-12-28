import { type ReactNode, memo, useEffect, useState } from 'react';
import type { LinePiece } from './diffLines';
import { PEEK_LINES, type Peek } from './peekRows';
import { formatElapsed } from './timing';

/** Text of a file or a command, with every character that would not be seen named by its number. */
export function Pieces({ pieces }: { pieces: readonly LinePiece[] }): ReactNode {
  return pieces.map((piece, at) =>
    piece.odd ? (
      <span key={at} className="diff-odd" title="A character that is not seen">
        {piece.text}
      </span>
    ) : (
      piece.text
    ),
  );
}

const Row = memo(
  function Row({ row }: { row: Peek['rows'][number] }): ReactNode {
    return (
      <div className={`peek-row ${row.kind}`} style={{ top: `calc(${String(row.at)} * 1lh)` }}>
        {row.number !== undefined && (
          <span className="peek-number" aria-hidden="true">
            {row.number}
          </span>
        )}
        {row.kind !== 'plain' && (
          <span className="peek-sign">{row.kind === 'added' ? '+' : '-'}</span>
        )}
        <Pieces pieces={row.pieces} />
      </div>
    );
  },
  // Rows are made anew each time more is told: most of them say the same as before.
  (one, other) =>
    one.row.at === other.row.at &&
    one.row.kind === other.row.kind &&
    one.row.number === other.row.number &&
    one.row.pieces.length === other.row.pieces.length &&
    one.row.pieces.every((piece, at) => {
      const now = other.row.pieces[at];
      return piece.text === now?.text && piece.odd === now.odd;
    }),
);

/**
 * The work itself, under the line of its step: the last lines of it, which
 * move up as more come, in a window of a few lines. Each line has a place of
 * its own and only the window moves over them, so nothing that is already
 * there is drawn again. It is not read out as it moves: the step is.
 */
export function PeekView({ peek }: { peek: Peek }): ReactNode {
  const first = peek.rows[0]?.at ?? 0;
  const end = (peek.rows.at(-1)?.at ?? 0) + 1;
  // Where the lines began when the window opened: until there are more than
  // fit, it grows with them.
  const [from] = useState(first);
  const height = Math.min(PEEK_LINES, end - Math.min(from, first));
  return (
    <div
      className="peek"
      role="group"
      aria-label={peek.label}
      aria-live="off"
      dir="ltr"
      style={{ height: `${String(height)}lh` }}
    >
      <div
        className="peek-lines"
        style={{ transform: `translateY(calc(${String(height - end)} * 1lh))` }}
      >
        {peek.rows.map((row) => (
          <Row key={row.at} row={row} />
        ))}
      </div>
    </div>
  );
}

/** How long one thing goes on before its time is shown: what ends sooner needs none. */
export const CLOCK_AFTER_MS = 3000;

/**
 * How long the thing at work has gone on, counting up, once it takes a
 * while. Without a moment it began at, it counts from when it is first
 * drawn. It is not read out as it ticks.
 */
export function Clock({ startedAt }: { startedAt?: number | undefined }): ReactNode {
  const [drawnAt] = useState(() => performance.now());
  const [now, setNow] = useState(drawnAt);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(performance.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const elapsed = now - (startedAt ?? drawnAt);
  return elapsed < CLOCK_AFTER_MS ? null : (
    <span aria-hidden="true" className="work-clock">
      {formatElapsed(elapsed)}
    </span>
  );
}

/** The line that says what goes on now, when no step does: that the model thinks, and about what. */
export function NowLine({
  words,
  startedAt,
  clock = true,
}: {
  words: string;
  startedAt?: number | undefined;
  /** Left out when it is not known how long this goes on already. */
  clock?: boolean;
}): ReactNode {
  return (
    <p className="work-now">
      <span className="shimmer">{words}</span>
      {clock && <Clock startedAt={startedAt} />}
    </p>
  );
}
