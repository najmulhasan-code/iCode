import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { IconButton } from '../controls/controls';
import type { ChatState, ChatStore, HistoryState } from '../store';

/** Rows are drawn in steps of so many: the steps that are in view, and one more on each side. */
const ROW_STEP = 20;

/**
 * The first step of rows in view, and the last. With thousands of chats,
 * drawing each row would hold the page up at every letter typed.
 */
function useStepsInView(
  frame: RefObject<HTMLElement | null>,
  count: number,
): readonly [number, number] {
  const [steps, setSteps] = useState<readonly [number, number]>([0, 0]);
  useLayoutEffect(() => {
    const scrolled = frame.current;
    const list = scrolled?.firstElementChild;
    if (scrolled === null || list === null || list === undefined) {
      return;
    }
    const look = (): void => {
      const height = (list.clientHeight / count) * ROW_STEP;
      const first = Math.floor(scrolled.scrollTop / height);
      const last = Math.floor((scrolled.scrollTop + scrolled.clientHeight) / height);
      setSteps((now) => (now[0] === first && now[1] === last ? now : [first, last]));
    };
    look();
    // The panel and the size of the text can change while the list is shown.
    const sizes = new ResizeObserver(look);
    sizes.observe(scrolled);
    sizes.observe(list);
    scrolled.addEventListener('scroll', look, { passive: true });
    return () => {
      sizes.disconnect();
      scrolled.removeEventListener('scroll', look);
    };
  }, [frame, count]);
  return steps;
}

/** What is said under the list, or in its place. */
function listNote({ items, matching, more }: HistoryState): string {
  if (more === 'failed') {
    return 'Some chats could not be read. Open the list again to try once more.';
  }
  if (matching.length > 0) {
    return '';
  }
  if (more === 'coming') {
    return 'Looking for chats…';
  }
  return items.length === 0 ? 'No chats yet.' : 'No chats match.';
}

/** The saved chats, in the place of the chat: a line to search them, and a row to open, stop or delete each. */
export function History({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const history = state.history;
  /** The row whose chat the person is asked to delete, once they pressed its trash button. */
  const [confirming, setConfirming] = useState<number | null>(null);
  /** The row that has the focus in it. */
  const [focused, setFocused] = useState<number | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [firstStep, lastStep] = useStepsInView(frame, history?.matching.length ?? 0);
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
  const note = listNote(history);
  // A row out of view stays on the page while the highlight, the focus or a question is in it.
  const drawn = history.matching.flatMap((item, index) => {
    const step = Math.floor(index / ROW_STEP);
    return (step >= firstStep - 1 && step <= lastStep + 1) ||
      index === history.highlighted ||
      item.key === focused ||
      item.key === confirming
      ? [{ item, index }]
      : [];
  });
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
      {history.matching.length > 0 && (
        <div ref={frame} className="min-h-0 flex-1 overflow-y-auto py-1">
          <ul
            id="history-list"
            role="listbox"
            aria-label="Chats"
            className="chat-rows"
            style={{ '--count': history.matching.length } as CSSProperties}
          >
            {drawn.map(({ item, index }) => (
              <li
                key={item.key}
                id={`history-item-${String(item.key)}`}
                role="option"
                aria-selected={index === history.highlighted}
                // Of a list that is not whole yet, the length is not known.
                aria-setsize={history.more === undefined ? history.matching.length : -1}
                aria-posinset={index + 1}
                style={{ '--at': index } as CSSProperties}
                onFocus={() => {
                  setFocused(item.key);
                }}
                onBlur={() => {
                  setFocused(null);
                }}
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
                      <span className="history-description truncate text-[0.92em] text-[var(--vscode-descriptionForeground)]">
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
        </div>
      )}
      {/* Always there, so that a screen reader says what comes into it. */}
      <p
        role="status"
        className={note === '' ? 'sr-only' : 'm-4 text-[var(--vscode-descriptionForeground)]'}
      >
        {note}
      </p>
    </section>
  );
}
