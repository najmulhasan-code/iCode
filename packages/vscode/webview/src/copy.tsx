import { type ReactNode, useEffect, useState } from 'react';

type CopyState = 'idle' | 'copying' | 'copied' | 'failed';

const WORD_BY_STATE: Record<CopyState, string> = {
  idle: 'Copy',
  copying: 'Copying',
  copied: 'Copied',
  failed: 'Could not copy',
};

/**
 * The word that copies something. It says "Copied" only once the extension
 * confirms that the text reached the clipboard, and says so when it did not.
 */
export function CopyButton({
  label,
  onCopy,
}: {
  label: string;
  onCopy: () => Promise<boolean>;
}): ReactNode {
  const [state, setState] = useState<CopyState>('idle');
  useEffect(() => {
    if (state !== 'copied' && state !== 'failed') {
      return undefined;
    }
    const timer = setTimeout(() => {
      setState('idle');
    }, 1800);
    return () => {
      clearTimeout(timer);
    };
  }, [state]);
  return (
    <button
      type="button"
      aria-label={state === 'idle' ? label : WORD_BY_STATE[state]}
      disabled={state === 'copying'}
      onClick={() => {
        setState('copying');
        void onCopy().then((ok) => {
          setState(ok ? 'copied' : 'failed');
        });
      }}
      className={`copy-button ${state === 'idle' ? '' : 'said'}`}
      // Drawn by the style, so that the word is no part of the text around it
      // when that is marked and copied, or read.
      data-word={WORD_BY_STATE[state]}
    />
  );
}
