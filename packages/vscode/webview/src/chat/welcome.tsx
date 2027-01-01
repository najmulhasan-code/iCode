import type { ReactNode } from 'react';
import type { ChatState, ChatStore } from '../store';
import { Wordmark } from '../controls/wordmark';

/** What an empty chat shows: the logo, and the way to a first key while there is none. */
export function Welcome({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  // Without a key no model can be reached, so that comes first.
  const needsKey = state.access !== null && !state.access.hasKey;
  const hasKeys =
    state.keys !== null &&
    state.keys.items.length +
      state.keys.old.length +
      (state.keys.found ?? []).filter((one) => one.problem === undefined).length +
      (state.keys.local ?? []).filter((one) => one.needsKey !== true).length >
      0;
  return (
    <div className={`welcome ${needsKey ? 'asks' : ''}`}>
      <Wordmark className="h-8 w-auto" />
      {needsKey ? (
        <>
          <p className="max-w-[18rem] text-center">Add an API key to start.</p>
          <button
            type="button"
            className="text-button rounded-md bg-[var(--vscode-button-background)] px-3 py-1.5 text-[var(--vscode-button-foreground)] hover:bg-[var(--vscode-button-hoverBackground)]"
            onClick={() => {
              // A key that is saved or found is chosen. With none, one is added.
              if (hasKeys) {
                store.openKeys();
              } else {
                store.addKey();
              }
            }}
          >
            {hasKeys ? 'Choose a key' : 'Add API key'}
          </button>
        </>
      ) : // The logo alone: the message box below says what to do.
      null}
    </div>
  );
}
