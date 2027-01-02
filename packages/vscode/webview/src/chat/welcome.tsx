import type { ReactNode } from 'react';
import { type ChatState, type ChatStore, MISSING_WORDS, missingOf } from '../store';
import { Wordmark } from '../controls/wordmark';

/**
 * What an empty chat shows: the logo, and the way to a first key while there
 * is none. Until the page is shown its first chat nothing is seen of it, as
 * that chat can be one with messages that is still being opened.
 */
export function Welcome({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  // Without a key no model can be reached, so that comes first.
  const missing = state.access?.hasKey === false ? missingOf(state) : undefined;
  return (
    <div
      className={`welcome ${missing === undefined ? '' : 'asks'} ${state.chatKey === null ? 'early' : ''}`}
    >
      <Wordmark className="h-8 w-auto" />
      {missing !== undefined ? (
        <>
          <p className="max-w-[18rem] text-center">
            {missing === 'model' ? 'Choose a model to start.' : 'Add an API key to start.'}
          </p>
          <button
            type="button"
            className="text-button rounded-md bg-[var(--vscode-button-background)] px-3 py-1.5 text-[var(--vscode-button-foreground)] hover:bg-[var(--vscode-button-hoverBackground)]"
            onClick={() => {
              store.openMissing();
            }}
          >
            {MISSING_WORDS[missing]}
          </button>
        </>
      ) : // The logo alone: the message box below says what to do.
      null}
    </div>
  );
}
