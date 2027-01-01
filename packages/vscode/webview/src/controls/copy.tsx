import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { type IconName, LineIcon } from './icons';

type State = 'idle' | 'busy' | 'done' | 'failed';

/** How something that an icon does has ended: done, given up by the person, or failed for a reason. */
export type Ended = 'done' | 'left' | { readonly failed: string };

/** How long an icon says what came of it. A reason takes longer to read. */
const SAID_MS = 1_800;
const FAILED_MS = 5_000;

/** Something to do, and what came of it for as long as that is said. */
export interface Act {
  readonly state: State;
  readonly why: string;
  readonly start: () => void;
}

export function useAct(run: () => Promise<Ended>): Act {
  const [now, setNow] = useState<{ state: State; why: string }>({ state: 'idle', why: '' });
  const latest = useRef(run);
  const busy = useRef(false);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    if (now.state !== 'done' && now.state !== 'failed') {
      return undefined;
    }
    const timer = setTimeout(
      () => {
        setNow({ state: 'idle', why: '' });
      },
      now.state === 'done' ? SAID_MS : FAILED_MS,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [now]);
  const start = useCallback(() => {
    if (busy.current) {
      return;
    }
    busy.current = true;
    setNow({ state: 'busy', why: '' });
    void latest
      .current()
      .catch((): Ended => ({ failed: '' }))
      .then((ended) => {
        busy.current = false;
        setNow(
          typeof ended === 'object'
            ? { state: 'failed', why: ended.failed }
            : { state: ended === 'done' ? 'done' : 'idle', why: '' },
        );
      });
  }, []);
  return { ...now, start };
}

/** The words of an icon: what it does, and what came of it. */
export interface ActWords {
  readonly does: string;
  readonly done: string;
  readonly failed: string;
}

/**
 * An icon that does something. It has no words of its own: they show beside
 * it when it is pointed at or reached by a key, and when it has failed. It
 * says that something is done only once that is known.
 */
export function ActIcon({
  icon,
  words,
  act: { state, why, start },
  className = '',
}: {
  icon: IconName;
  words: ActWords;
  act: Act;
  className?: string;
}): ReactNode {
  const said =
    state === 'done'
      ? words.done
      : state === 'failed'
        ? `${words.failed}${why === '' ? '' : `: ${why}`}`
        : words.does;
  return (
    <button
      type="button"
      aria-label={said}
      // It keeps the focus while it is at work, which a disabled one would lose.
      aria-disabled={state === 'busy'}
      onClick={start}
      className={`act-icon ${state === 'done' || state === 'failed' ? `said ${state}` : ''} ${className}`}
      // Drawn by the style, so that the words are no part of the text around
      // the icon when that is marked and copied, or read.
      data-words={said}
    >
      <LineIcon name={state === 'done' ? 'done' : state === 'failed' ? 'failed' : icon} />
    </button>
  );
}

/** The icon that copies a text. It shows a check only once the extension confirms the copy. */
export function CopyButton({
  label,
  onCopy,
}: {
  label: string;
  onCopy: () => Promise<boolean>;
}): ReactNode {
  const act = useAct(async () => ((await onCopy()) ? 'done' : { failed: '' }));
  return (
    <ActIcon
      icon="copy"
      words={{ does: label, done: 'Copied', failed: 'Could not copy' }}
      act={act}
      className="copy-button"
    />
  );
}
