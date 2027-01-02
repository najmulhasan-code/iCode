import { IMAGE_TYPES } from '@icode/protocol';
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Icon } from '../controls/controls';
import { ContextMeter } from '../controls/meter';
import { type ChatState, type ChatStore, MISSING_WORDS, askedAbout, missingOf } from '../store';
import { composerTakesFocus, enterKey, whenHere } from './timing';
import { BoxImages } from '../images/images';
import { filesPasted } from '../images/takeImage';
import { useDrop } from '../images/useDrop';
import { Sheet } from '../controls/sheet';
import { MODES, ModeMenu } from '../controls/modeMenu';
import { KeyForm } from '../keys/keyForm';
import { KeyList } from '../keys/keyList';
import { LEVEL_WORDS, levelInUse } from '../providers/levels';
import { ModelList } from '../providers/modelList';
import type { KeysNote } from '../../../src/keys/shownKeys';

/** How long clicks in the place of Stop still count as meant for it. */
const AFTER_STOP_MS = 700;

const NO_KEYS: KeysNote = { items: [], old: [] };

/** The message box: the text, the choices under it, and the sheets that open above it. */
export function Composer({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const input = useRef<HTMLTextAreaElement>(null);
  const working = state.pending !== null;
  // While the reply asks about something, a message is the answer to it.
  const asking = state.pending !== null && askedAbout(state.pending.parts) !== undefined;
  const { draftImages } = state;
  // An answer is words: the images wait for the next message.
  const canSend =
    state.chatKey !== null && (state.draft.trim() !== '' || (draftImages.length > 0 && !asking));
  const picker = useRef<HTMLInputElement>(null);
  const addImages = useCallback(
    (files: readonly File[]) => {
      if (files.length > 0) {
        store.addImages(files);
        input.current?.focus();
      }
    },
    [store],
  );
  const over = useDrop(addImages);
  // Never while the list of keys is open: the cursor in the message would close it.
  const keysShown = useRef(state.keysOpen);
  useEffect(() => {
    keysShown.current = state.keysOpen;
  }, [state.keysOpen]);
  useEffect(() => {
    if (state.focusComposer > 0 && !keysShown.current) {
      input.current?.focus();
    }
  }, [state.focusComposer]);
  useEffect(
    () =>
      whenHere(() => {
        if (!keysShown.current) {
          input.current?.focus();
        }
      }),
    [],
  );
  // After a reply the cursor comes back here, unless the person has put it
  // somewhere else, such as on a line of the reply they opened. It is never
  // taken from a file or another part of the window: what is typed there
  // would go into the message.
  useEffect(() => {
    if (
      !keysShown.current &&
      document.hasFocus() &&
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
  // No key is in use, and the empty chat with its own button for that is not there.
  const missing =
    state.access?.hasKey === false && (state.entries.length > 0 || working)
      ? missingOf(state)
      : undefined;
  // A message waits for a key that is added or chosen now.
  const toSend =
    state.access?.hasKey === false && (state.draft.trim() !== '' || draftImages.length > 0);
  // What is pressed in this box for a key. Mostly nothing is: the keys are also asked for with
  // the button at the top of the panel, outside this page, and by sending a message without one.
  const keysOpener = useRef<HTMLElement | null>(null);
  const sheetOpen = state.keysOpen || state.models !== null;
  // When the keys or the models close and the cursor is nowhere, it goes to the message.
  useEffect(() => {
    if (!state.keysOpen) {
      keysOpener.current = null;
    }
    if (!sheetOpen && document.hasFocus() && document.activeElement === document.body) {
      input.current?.focus();
    }
  }, [state.keysOpen, sheetOpen]);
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
          opener={keysOpener}
          onClose={() => {
            store.closeKeys();
          }}
        >
          {state.keyForm ? (
            <KeyForm
              toSend={toSend}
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
              toSend={toSend && missingOf(state) === 'keys'}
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
              firstChoice.current ||= missingOf(state) === 'model';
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
      {/* How many there are, for who does not see them come and go. */}
      <div aria-live="polite" className="sr-only">
        {draftImages.length === 0
          ? ''
          : `${String(draftImages.length)} ${draftImages.length === 1 ? 'image' : 'images'} in this message`}
      </div>
      <div
        className={`composer ${over ? 'over' : ''} relative flex flex-col gap-1 rounded-[10px] border border-[var(--vscode-input-border,var(--vscode-widget-border,transparent))] bg-[var(--vscode-input-background)] px-3 pt-2 pb-1.5`}
      >
        {draftImages.length > 0 && (
          <BoxImages
            images={draftImages}
            onRemove={(at) => {
              store.removeImage(at);
            }}
          />
        )}
        {state.notAdded !== null && (
          <p role="alert" className="not-added">
            {state.notAdded}
          </p>
        )}
        <textarea
          ref={input}
          rows={1}
          aria-label="Message"
          placeholder={placeholder}
          value={state.draft}
          onChange={(event) => {
            store.setDraft(event.target.value);
          }}
          onPaste={(event) => {
            const files = filesPasted(event.clipboardData);
            if (files.length > 0) {
              event.preventDefault();
              addImages(files);
            }
          }}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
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
          <input
            ref={picker}
            type="file"
            accept={IMAGE_TYPES.join()}
            multiple
            hidden
            onChange={(event) => {
              addImages([...(event.target.files ?? [])]);
              // The same file can be picked again.
              event.target.value = '';
            }}
          />
          <button
            type="button"
            aria-label="Add images"
            title="Add images. You can also paste or drop them."
            onClick={() => {
              picker.current?.click();
            }}
            className="icon-button add-images flex shrink-0 items-center justify-center"
          >
            <Icon name="file-media" />
          </button>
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
          {missing !== undefined && (
            <button
              ref={modelButton}
              type="button"
              aria-expanded={sheetOpen}
              onClick={(event) => {
                setSheet(null);
                if (sheetOpen) {
                  store.closeKeys();
                  store.closeModels();
                } else {
                  keysOpener.current = event.currentTarget;
                  store.openMissing();
                }
              }}
              className="text-button composer-choice min-w-0 truncate"
            >
              {MISSING_WORDS[missing]}
            </button>
          )}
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
