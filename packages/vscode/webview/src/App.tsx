import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { type RulesLine, usedTools } from '../../src/panelProtocol';
import { IconButton } from './controls/controls';
import { Thread } from './chat/conversation';
import { PictureWays } from './drawing/ways';
import type { ChatState, ChatStore } from './store';
import { stopsReply } from './chat/timing';
import { Welcome } from './chat/welcome';
import { Settled, waitingWords, questionWords, goingWords } from './chat/screenReader';
import { Composer } from './chat/composer';

export function App({ store }: { store: ChatStore }): ReactNode {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const { textSize } = state;
  useLayoutEffect(() => {
    if (textSize !== null) {
      document.documentElement.style.setProperty('--chat-font-size', `${String(textSize)}px`);
    }
  }, [textSize]);
  return (
    <PictureWays value={store.pictures}>
      {state.history === null ? (
        <Chat store={store} state={state} />
      ) : (
        <History store={store} state={state} />
      )}
    </PictureWays>
  );
}

// ------------------------------------------------------------------ the chat

function Chat({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const empty = state.entries.length === 0 && state.pending === null;
  const working = state.pending !== null;
  // Escape stops the reply, wherever the cursor is. Anything that takes the
  // key first, such as the open details of the meter, keeps it.
  useEffect(() => {
    if (!working) {
      return undefined;
    }
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (stopsReply(event, true)) {
        event.preventDefault();
        store.stop();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [store, working]);
  return (
    <div className="flex h-full flex-col">
      {/*
        Tells a screen reader once that a reply is on its way. It is always
        here and outside the conversation, which is marked busy while a reply
        is written and may hold its changes back until then.
      */}
      <div role="status" className="sr-only">
        {working
          ? (questionWords(state.pending.parts) ??
            // Said once, at the start: not again after a question is answered.
            (state.pending.reply === '' && !usedTools(state.pending.parts) ? (
              'iCode is working'
            ) : (
              <Settled words={goingWords(state.pending.parts)} />
            )))
          : ''}
      </div>
      {/* What became of a message sent meanwhile: the conversation itself is busy, and is not read out. */}
      <div aria-live="polite" className="sr-only">
        {waitingWords(state)}
      </div>
      {state.inTab && (
        // A tab has no view title of its own for these, as the side view has.
        <div className="flex justify-end gap-1 px-2 pt-1">
          <IconButton
            label="New chat"
            icon="add"
            onClick={() => {
              store.newChat();
            }}
          />
          <IconButton
            label="Chat history"
            icon="history"
            onClick={() => {
              store.askHistory();
            }}
          />
          <IconButton
            label="API keys"
            icon="key"
            onClick={() => {
              store.openKeys();
            }}
          />
        </div>
      )}
      {empty ? <Welcome store={store} state={state} /> : <Thread store={store} state={state} />}
      <Composer store={store} state={state} />
      {state.rules !== null && <RulesNote store={store} rules={state.rules} />}
      {state.notSaved !== null && (
        <p className="px-4 pb-2 text-[0.92em] text-[var(--vscode-descriptionForeground)]">
          {state.notSaved}
        </p>
      )}
    </div>
  );
}

/**
 * The quiet line that names the project rules (AGENTS.md) the model follows
 * in this chat. Each folder name opens its file.
 */
function RulesNote({ store, rules }: { store: ChatStore; rules: RulesLine }): ReactNode {
  return (
    <p className="px-4 pb-2 text-[0.92em] text-[var(--vscode-descriptionForeground)]">
      {rules.folders.length > 0 && (
        <>
          Following AGENTS.md in{' '}
          {rules.folders.map((folder, index) => (
            <span key={index}>
              {index > 0 && ', '}
              <button
                type="button"
                className="icode-link"
                title={`Open the AGENTS.md of ${folder}`}
                onClick={() => {
                  store.openRules(index);
                }}
              >
                {folder}
              </button>
            </span>
          ))}
          .
        </>
      )}
      {rules.note !== undefined && (rules.folders.length > 0 ? ' ' : '') + rules.note}
    </p>
  );
}

// ------------------------------------------------------------- the chat list

function History({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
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
