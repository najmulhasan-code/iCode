import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { type KeysNote, type RulesLine, usedTools } from '../../src/panelProtocol';
import { Icon, IconButton } from './controls/controls';
import { Thread } from './chat/conversation';
import { PictureWays } from './drawing/ways';
import { ContextMeter } from './controls/meter';
import { type ChatState, type ChatStore, askedAbout } from './store';
import { composerTakesFocus, enterKey, stopsReply } from './chat/timing';
import { Welcome } from './chat/welcome';
import { Settled, waitingWords, questionWords, goingWords } from './chat/screenReader';
import { Sheet } from './controls/sheet';
import { MODES, ModeMenu } from './controls/modeMenu';
import { KeyForm } from './keys/keyForm';
import { KeyList } from './keys/keyList';
import { LEVEL_WORDS, levelInUse } from './providers/levels';
import { ModelList } from './providers/picker';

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

/** How long clicks in the place of Stop still count as meant for it. */
const AFTER_STOP_MS = 700;

const NO_KEYS: KeysNote = { items: [], old: [] };

function Composer({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const input = useRef<HTMLTextAreaElement>(null);
  const working = state.pending !== null;
  // While the reply asks about something, a message is the answer to it.
  const asking = state.pending !== null && askedAbout(state.pending.parts) !== undefined;
  const canSend = state.chatKey !== null && state.draft.trim() !== '';
  // Never while the list of keys is open: the cursor in the message would close it.
  const keysShown = useRef(state.keysOpen);
  useEffect(() => {
    keysShown.current = state.keysOpen;
  }, [state.keysOpen]);
  useEffect(() => {
    if (!keysShown.current) {
      input.current?.focus();
    }
  }, [state.focusComposer]);
  // After a reply the cursor comes back here, unless the person has put it
  // somewhere else, such as on a line of the reply they opened.
  useEffect(() => {
    if (
      !keysShown.current &&
      composerTakesFocus(document.activeElement, document.body, input.current)
    ) {
      input.current?.focus();
    }
  }, [state.replyEnded]);
  // When Stop was pressed: Send comes to its place once a message that waited is back in the box.
  const stopped = useRef(-Infinity);
  const placeholder = asking
    ? 'Yes, no, or something else'
    : // From the first message on, whatever is written is part of a talk that goes on.
      state.entries.length === 0 && !working
      ? 'What should iCode do?'
      : 'Reply to iCode';
  const [sheet, setSheet] = useState<'mode' | null>(null);
  const modeButton = useRef<HTMLButtonElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const level = levelInUse(state.access);
  // Set once the first model is picked in the list that is open.
  const firstChoice = useRef(false);
  // The list of keys is asked for by the key button at the top of the panel, outside this page.
  const noOpener = useRef<HTMLElement>(null);
  // When the list of keys closes and the cursor is nowhere, it goes to the message.
  useEffect(() => {
    if (!state.keysOpen && document.activeElement === document.body) {
      input.current?.focus();
    }
  }, [state.keysOpen]);
  return (
    <form
      className="relative px-3 pt-1 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        store.send();
        // Sent with the pointer on the Send button. The cursor returns to
        // the text, so the person can keep typing.
        input.current?.focus();
      }}
    >
      {sheet === 'mode' && state.mode !== null && (
        <Sheet
          opener={modeButton}
          onClose={() => {
            setSheet(null);
          }}
        >
          <ModeMenu
            mode={state.mode}
            onPick={(mode) => {
              if (mode !== state.mode) {
                store.setMode(mode);
              }
              setSheet(null);
              modeButton.current?.focus();
            }}
          />
        </Sheet>
      )}
      {state.keysOpen && (
        <Sheet
          opener={noOpener}
          onClose={() => {
            store.closeKeys();
          }}
        >
          {state.keyForm ? (
            <KeyForm
              taken={(state.keys ?? NO_KEYS).items.map((item) => item.place)}
              onSave={(key, place, address, name) => {
                store.saveKey(key, place, address, name);
              }}
              onCancel={() => {
                store.leaveKeyForm();
              }}
            />
          ) : (
            <KeyList
              keys={state.keys ?? NO_KEYS}
              says={
                state.keys !== null
                  ? undefined
                  : state.keysFailed
                    ? 'Your saved keys could not be read.'
                    : 'Reading your saved keys'
              }
              store={store}
            />
          )}
        </Sheet>
      )}
      {state.models !== null && (
        <Sheet
          opener={modelButton}
          waits={state.models.state === 'loading'}
          roomy={
            state.models.state === 'loading' ||
            (state.models.state === 'ready' && state.models.asking === true)
          }
          onClose={() => {
            firstChoice.current = false;
            store.closeModels();
          }}
        >
          <ModelList
            models={state.models}
            access={state.access}
            onPick={(id, choice) => {
              firstChoice.current ||= state.access?.modelNeeded === true;
              store.pickModel(id, choice);
              if (choice.stay !== true) {
                // Back to the button that opened the list. A first choice lets
                // a message be sent, so the cursor goes to the message.
                (firstChoice.current ? input : modelButton).current?.focus();
                firstChoice.current = false;
              }
            }}
          />
        </Sheet>
      )}
      <div className="composer relative flex flex-col gap-1 rounded-[10px] border border-[var(--vscode-input-border,var(--vscode-widget-border,transparent))] bg-[var(--vscode-input-background)] px-3 pt-2 pb-1.5">
        <textarea
          ref={input}
          rows={1}
          aria-label="Message"
          placeholder={placeholder}
          value={state.draft}
          onChange={(event) => {
            store.setDraft(event.target.value);
          }}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            // Enter sends. Shift and Enter starts a new line.
            const enter = enterKey({
              key: event.key,
              shiftKey: event.shiftKey,
              repeat: event.repeat,
              isComposing: event.nativeEvent.isComposing,
            });
            if (enter !== 'other') {
              event.preventDefault();
            }
            if (enter === 'send') {
              store.send();
            }
            // Up in the empty box brings back the last message that waits.
            if (
              event.key === 'ArrowUp' &&
              !(event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) &&
              !event.nativeEvent.isComposing &&
              store.takeLast()
            ) {
              event.preventDefault();
            }
          }}
          className="max-h-[200px] w-full resize-none bg-transparent leading-[1.45] text-[var(--vscode-input-foreground)] outline-none placeholder:text-[var(--vscode-input-placeholderForeground)]"
        />
        <div className="composer-row flex items-center justify-end gap-1.5">
          {state.mode !== null && (
            <button
              ref={modeButton}
              type="button"
              aria-haspopup="menu"
              aria-expanded={sheet === 'mode'}
              title={`${MODES[state.mode].name}: how changes to files are made. Click to choose.`}
              onClick={() => {
                store.closeModels();
                store.closeKeys();
                setSheet(sheet === 'mode' ? null : 'mode');
              }}
              className="text-button composer-choice flex shrink-0 items-center gap-1"
            >
              <Icon name={MODES[state.mode].icon} />
              <span className="choice-word">{MODES[state.mode].name}</span>
            </button>
          )}
          {/*
            Its room is all of the row that is free, and is there before it is:
            the name of the model does not move for it.
          */}
          <span className="meter-room">
            {/* Keyed by the chat, so open details never carry over to another chat. */}
            <ContextMeter key={state.chatKey ?? -1} context={state.context} />
          </span>
          {state.access?.hasKey === true && state.access.model !== undefined && (
            <button
              ref={modelButton}
              type="button"
              aria-haspopup="listbox"
              aria-expanded={state.models !== null}
              title={
                state.access.modelNeeded === true
                  ? state.access.model
                  : `Model: ${state.access.model}.${level === undefined ? '' : ` How much it thinks: ${LEVEL_WORDS[level].full}.`} Click to choose another.`
              }
              aria-label={
                state.access.modelNeeded === true
                  ? state.access.model
                  : `Model: ${state.access.model}.${level === undefined ? '' : ` How much it thinks: ${LEVEL_WORDS[level].full}.`} Choose another.`
              }
              onKeyDown={(event) => {
                // Enter still held down from a pick in the list does not open it again.
                if (event.key === 'Enter' && event.repeat) {
                  event.preventDefault();
                }
              }}
              onClick={() => {
                if (state.models === null) {
                  setSheet(null);
                  store.closeKeys();
                  store.openModels();
                } else {
                  store.closeModels();
                }
              }}
              className="text-button composer-choice flex min-w-0 items-baseline gap-2"
            >
              {/* In a narrow panel the name gives way, and the level stays whole. */}
              <span className="min-w-0 truncate">{state.access.model}</span>
              {level !== undefined && (
                <span className="choice-level shrink-0">{LEVEL_WORDS[level].word}</span>
              )}
            </button>
          )}
          {/*
            One button: Stop while a reply is written, and Send as soon as
            there is something to send. Escape stops the reply either way.
            The two are separate elements. Otherwise the Stop button that has
            the focus would become the Send button and keep it, and the next
            key press would send what is typed.
          */}
          {working && !canSend ? (
            <button
              key="stop"
              type="button"
              aria-label="Stop"
              title="Stop (Esc)"
              onClick={(event) => {
                // The second click of a double click on Send, which was here a moment ago.
                if (event.detail > 1) {
                  return;
                }
                stopped.current = event.timeStamp;
                store.stop();
                // The button goes away, so the cursor returns to the text.
                input.current?.focus();
              }}
              className="send-button stop-button flex h-[26px] shrink-0 w-[26px] items-center justify-center rounded-[7px]"
            >
              <Icon name="primitive-square" />
            </button>
          ) : (
            <button
              key="send"
              type="submit"
              aria-label="Send"
              title="Send"
              disabled={!canSend}
              onClick={(event) => {
                // One more click of a hand that still presses Stop sends nothing. A key press has no detail.
                if (event.detail > 0 && event.timeStamp - stopped.current < AFTER_STOP_MS) {
                  event.preventDefault();
                }
              }}
              className="send-button flex h-[26px] shrink-0 w-[26px] items-center justify-center rounded-[7px]"
            >
              {/* The ">" of the iCode mark turned to point up, in the same weight. */}
              <svg
                className="send-chevron"
                width="14"
                height="14"
                viewBox="128 128 256 256"
                aria-hidden="true"
              >
                <polyline
                  points="176,296 256,216 336,296"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="48"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
      </div>
    </form>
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
