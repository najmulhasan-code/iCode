import { type ReactNode, useEffect, useRef, useState } from 'react';
import { IconButton } from '../controls/controls';
import type { ChatState, ChatStore } from '../store';

/** The saved chats, in the place of the chat: a line to search them, and a row to open, stop or delete each. */
export function History({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const history = state.history;
  /** The row whose chat the person is asked to delete, once they pressed its trash button. */
  const [confirming, setConfirming] = useState<number | null>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    search.current?.focus();
  }, []);
  // The highlighted row stays in view as the arrow keys move it, while the
  // cursor stays in the search box.
  const highlightedKey = history?.matching[history.highlighted]?.key;
  useEffect(() => {
    if (highlightedKey !== undefined) {
      document
        .getElementById(`history-item-${String(highlightedKey)}`)
        ?.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedKey]);
  if (history === null) {
    return null;
  }
  const active = history.matching[history.highlighted];
  return (
    <section
      className="flex h-full flex-col"
      aria-label="Chat history"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          // Escape first leaves the question in a row, then the list.
          if (confirming === null) {
            store.closeHistory();
          } else {
            setConfirming(null);
            search.current?.focus();
          }
        }
      }}
    >
      <div className="flex items-center gap-1.5 border-b border-[var(--vscode-widget-border,var(--vscode-panel-border))] px-2 py-2">
        <IconButton
          label="Back to the chat"
          icon="arrow-left"
          onClick={() => {
            store.closeHistory();
          }}
        />
        <input
          ref={search}
          type="text"
          role="combobox"
          aria-label="Search chats"
          aria-controls="history-list"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-activedescendant={
            active === undefined ? undefined : `history-item-${String(active.key)}`
          }
          placeholder="Search chats"
          autoComplete="off"
          spellCheck={false}
          value={history.query}
          onChange={(event) => {
            store.setQuery(event.target.value);
          }}
          onKeyDown={(event) => {
            // Keys that finish a character being composed belong to the search box.
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              store.moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              // A row that asks whether to delete its chat is not opened by Enter.
              if (history.matching[history.highlighted]?.key !== confirming) {
                store.pickHighlighted();
              }
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)] px-2 py-1 text-[var(--vscode-input-foreground)] outline-none placeholder:text-[var(--vscode-input-placeholderForeground)] focus:border-[var(--vscode-focusBorder)]"
        />
      </div>
      {history.matching.length === 0 ? (
        <p className="m-4 text-[var(--vscode-descriptionForeground)]">
          {history.items.length === 0 ? 'No chats yet.' : 'No chats match.'}
        </p>
      ) : (
        <ul
          id="history-list"
          role="listbox"
          aria-label="Chats"
          className="flex-1 overflow-y-auto py-1"
        >
          {history.matching.map((item, index) => (
            <li
              key={item.key}
              id={`history-item-${String(item.key)}`}
              role="option"
              aria-selected={index === history.highlighted}
              className="chat-row history-item group flex cursor-pointer items-center gap-1 px-4 py-1.5"
              onClick={() => {
                if (confirming !== item.key) {
                  store.pick(item.key);
                }
              }}
            >
              {confirming === item.key ? (
                // Asked here, in the row: a deleted chat cannot be brought back.
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">Delete this chat?</span>
                  <button
                    type="button"
                    className="rounded px-2 py-0.5 text-[var(--vscode-button-foreground)] bg-[var(--vscode-button-background)]"
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirming(null);
                      store.deleteChat(item.key);
                      // The row goes away, so the focus goes back to the search box.
                      search.current?.focus();
                    }}
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    className="rounded px-2 py-0.5"
                    // The question takes the focus from the trash button it replaced.
                    autoFocus
                    onClick={(event) => {
                      event.stopPropagation();
                      setConfirming(null);
                      search.current?.focus();
                    }}
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                <>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate">{item.title}</span>
                    <span className="history-description text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                      {item.description}
                      {item.state === undefined
                        ? null
                        : item.state === 'waiting'
                          ? ', has a question for you'
                          : ', working'}
                    </span>
                  </span>
                  {item.state !== undefined && (
                    <span
                      onClick={(event) => {
                        event.stopPropagation();
                      }}
                    >
                      <IconButton
                        label="Stop this chat"
                        icon="primitive-square"
                        onClick={() => {
                          store.stopChat(item.key);
                        }}
                      />
                    </span>
                  )}
                  {item.deletable === true && (
                    <span
                      onClick={(event) => {
                        event.stopPropagation();
                      }}
                    >
                      <IconButton
                        label="Delete chat"
                        icon="trash"
                        onClick={() => {
                          setConfirming(item.key);
                        }}
                      />
                    </span>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
