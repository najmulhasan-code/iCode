// When several conversations work in the same folders, what changed while
// a command of one of them ran may have been written by another: by its
// tools that edit, by a discard of its changes, or by a command of its own.
// The snapshots around the command cannot tell these apart. This record
// can: it holds when each conversation wrote, so that a path another
// conversation wrote while the command ran is never taken back as the
// command's.
//
// Times are the ticks of one counter, which only goes up: two spans
// overlap when neither ended before the other began. A span is kept only
// while a command window that is still open may overlap it.

/** Paths are told apart without case where the disk does so. */
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';

/** A real path as the record compares it. */
export const writeKey = (real: string): string => (FOLD_CASE ? real.toLowerCase() : real);

interface Span {
  readonly owner: object;
  readonly start: number;
  end: number | undefined;
  /** The paths written, by `writeKey`; nothing when they are not known. */
  readonly paths: ReadonlySet<string> | undefined;
  /** A window around a command: it asks the record what others wrote in it. */
  readonly window: boolean;
}

/** One span of writing, or one window around a command, while it lasts. */
export interface WriteSpan {
  /** Says that it is over. Once is enough; later calls change nothing. */
  end(): void;
}

/** What other conversations wrote during a window. */
export interface WrittenByOthers {
  /** The paths, by `writeKey`. */
  readonly paths: ReadonlySet<string>;
  /** Something of unknown paths was written, as by a command: every path may be theirs. */
  readonly unknown: boolean;
}

/** The writes of all the conversations of one workspace, for as long as they can matter. */
export class WriteRecord {
  #clock = 0;
  readonly #spans = new Set<Span>();

  #tick(): number {
    this.#clock += 1;
    return this.#clock;
  }

  /**
   * Begins a span of writing. Begun before the first byte is written, and
   * ended once the last is.
   *
   * @param paths The real paths that may be written, or nothing when they are not known.
   */
  writing(owner: object, paths?: Iterable<string>): WriteSpan {
    return this.#begin(
      owner,
      paths === undefined ? undefined : new Set([...paths].map(writeKey)),
      false,
    );
  }

  /**
   * Begins a window around a command: begun before the snapshot from before
   * it is asked for. What others wrote in it is asked with `others` once
   * the snapshot after it is taken, and then the window is ended.
   */
  window(owner: object): WriteSpan & { others(): WrittenByOthers } {
    const span = this.#begin(owner, undefined, true);
    return {
      end: () => {
        span.end();
      },
      others: () => {
        const until = this.#tick();
        const paths = new Set<string>();
        let unknown = false;
        for (const other of this.#spans) {
          if (
            other.owner === owner ||
            other.start > until ||
            (other.end ?? Infinity) < span.start
          ) {
            continue;
          }
          if (other.paths === undefined) {
            unknown = true;
          } else {
            for (const path of other.paths) {
              paths.add(path);
            }
          }
        }
        return { paths, unknown };
      },
    };
  }

  #begin(
    owner: object,
    paths: ReadonlySet<string> | undefined,
    window: boolean,
  ): { readonly start: number; end(): void } {
    const span: Span = { owner, start: this.#tick(), end: undefined, paths, window };
    this.#spans.add(span);
    return {
      start: span.start,
      end: () => {
        if (span.end === undefined) {
          span.end = this.#tick();
          this.#prune();
        }
      },
    };
  }

  /** Lets go of every span that ended before each open window began. */
  #prune(): void {
    let oldest = Infinity;
    for (const span of this.#spans) {
      if (span.window && span.end === undefined) {
        oldest = Math.min(oldest, span.start);
      }
    }
    for (const span of this.#spans) {
      if (span.end !== undefined && span.end < oldest) {
        this.#spans.delete(span);
      }
    }
  }

  /** How many spans are kept: for tests. */
  get size(): number {
    return this.#spans.size;
  }
}
