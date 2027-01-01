import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  CHANGE_MODES,
  type ChangeMode,
  type KeysNote,
  keyOwner,
  type Level,
  type ModelAccess,
  type ModelLine,
  type ModelsNote,
  type PickedModel,
  type ReplyPart,
  type RulesLine,
  type SentNote,
  usedTools,
} from '../../src/panelProtocol';
import {
  KEY_PLACES,
  KNOWN_SERVERS,
  keyServer,
  type KeyPlace,
  addressProblem,
  placeAddress,
  hostOf,
  ANTHROPIC_ADDRESS,
  OPENAI_ADDRESS,
  keyWords,
  nameProblem,
  writtenAddress,
} from '../../src/keyRules';
import { BACKGROUND_HINT } from './boxes';
import { Icon, IconButton } from './controls';
import { Thread } from './conversation';
import { linePieces } from './diffLines';
import { ContextMeter } from './meter';
import { STAYS } from './replyRows';
import { statusOf } from './status';
import { type ChatState, type ChatStore, askedAbout } from './store';
import { composerTakesFocus, enterKey, stopsReply } from './timing';
import { questionOf } from './toolWords';

/**
 * The full logo, "> iCode": the icon's i is the first letter of the name, so
 * the name is never written beside the icon. Light or dark with the theme.
 * The letters are the brand's own outlines, never set in a font.
 */
function Wordmark({ className }: { className: string }): ReactNode {
  return (
    <svg
      className={`wordmark ${className}`}
      viewBox="0 -158.82 659.7 161.1"
      role="img"
      aria-label="iCode"
    >
      <polyline
        className="mark-arrow"
        points="16.18,-138.24 75,-79.41 16.18,-20.59"
        fill="none"
        strokeWidth="32.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect className="mark-dot" x="122.06" y="-158.82" width="41.18" height="41.18" rx="8.82" />
      <rect className="mark-stem" x="122.06" y="-100" width="41.18" height="100" rx="8.82" />
      <g className="mark-stem">
        <path
          transform="translate(175.93 0) scale(0.09470 -0.09470)"
          d="M764 -24C1145 -24 1414 208 1456 560H1037C1011 420 915 336 772 336C569 336 460 484 460 744C460 1005 570 1154 772 1154C915 1154 1012 1069 1037 928H1456C1415 1280 1145 1514 764 1514C357 1514 40 1242 40 744C40 250 357 -24 764 -24Z"
        />
        <path
          transform="translate(315.47 0) scale(0.09470 -0.09470)"
          d="M622 -24C966 -24 1198 190 1198 528C1198 865 966 1080 622 1080C279 1080 46 865 46 528C46 189 279 -24 622 -24ZM622 288C527 288 450 369 450 528C450 687 527 768 622 768C717 768 794 687 794 528C794 369 717 288 622 288Z"
        />
        <path
          transform="translate(431.33 0) scale(0.09470 -0.09470)"
          d="M502 -24C642 -24 749 40 797 164H798V0H1194V1490H794V918H793C726 1029 635 1080 498 1080C233 1080 46 853 46 530C46 194 225 -24 502 -24ZM621 290C512 290 450 384 450 530C450 675 512 768 621 768C730 768 808 675 808 530C808 384 730 290 621 290Z"
        />
        <path
          transform="translate(550.61 0) scale(0.09470 -0.09470)"
          d="M607 -24C885 -24 1109 129 1148 345H794C772 288 708 254 623 254C507 254 437 320 434 432H1152V539C1152 856 923 1080 599 1080C275 1080 46 851 46 528C46 205 278 -24 607 -24ZM437 656C451 743 513 794 610 794C707 794 769 743 783 656Z"
        />
      </g>
    </svg>
  );
}

export function App({ store }: { store: ChatStore }): ReactNode {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const { textSize } = state;
  useLayoutEffect(() => {
    if (textSize !== null) {
      document.documentElement.style.setProperty('--chat-font-size', `${String(textSize)}px`);
    }
  }, [textSize]);
  return state.history === null ? (
    <Chat store={store} state={state} />
  ) : (
    <History store={store} state={state} />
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

/** How long a step goes on before a screen reader is told of it. */
export const SAY_STEP_AFTER_MS = 1500;

/**
 * The words of the step at work, once it has gone on for a moment: the many
 * short steps would otherwise be read out one over the other.
 */
function Settled({ words }: { words: string }): ReactNode {
  const [said, setSaid] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setSaid(words);
    }, SAY_STEP_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [words]);
  return said === words ? said : '';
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

/**
 * Where the messages the person sent while a reply is written stand, for a
 * screen reader. They are counted, so that each one more, and each one that
 * was read, changes the words and is said.
 */
function waitingWords({ waiting, pending, notSent }: ChatState): string {
  const last = waiting.reduce<SentNote | undefined>(
    (latest, note) => (latest === undefined || note.key > latest.key ? note : latest),
    undefined,
  );
  const sent = pending?.parts.filter((part) => part.kind === 'sent') ?? [];
  if (notSent !== null) {
    return notSent;
  }
  if ((last ?? sent.at(-1))?.late === true) {
    return STAYS;
  }
  const count = (many: number, one: string, more: string): readonly string[] =>
    many === 0 ? [] : [many === 1 ? `Your message ${one}` : `${String(many)} messages ${more}`];
  const next = waiting.filter(({ state }) => state === 'next').length;
  return [
    ...count(sent.filter(({ state }) => state === undefined).length, 'was read', 'were read'),
    ...count(next, 'is next', 'are next'),
    ...count(waiting.length - next, 'is not read yet', 'are not read yet'),
  ].join('. ');
}

/** What a screen reader says while a request needs a yes, if one does. */
function questionWords(parts: readonly ReplyPart[]): string | undefined {
  const call = askedAbout(parts);
  const asked = parts.filter((part) => part.kind === 'tool').find((part) => part.call === call);
  if (asked?.command !== undefined) {
    // The question as it stands in the chat, with the command it is about.
    const { command, background } = asked.command;
    const words = [questionOf(asked), ...command.split(/\r?\n/)].map((line) =>
      linePieces(line)
        .map((piece) => piece.text)
        .join(''),
    );
    return [...words, ...(background === true ? [BACKGROUND_HINT] : [])].join(' ');
  }
  if (asked?.change === undefined) {
    return undefined;
  }
  return questionOf(asked, (path) => path);
}

/** The words of the step that goes on now, for a screen reader, or nothing between steps. */
function goingWords(parts: readonly ReplyPart[]): string {
  const { about, words } = statusOf(parts, []);
  return about.startsWith('call') ? words : '';
}

function Welcome({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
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
    // At a height of its own, so that it stays where it is while the message below it grows.
    <div className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-hidden pt-[38vh] text-[var(--vscode-descriptionForeground)]">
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

/** The two ways changes are made, as the person reads them. */
const MODES: Readonly<Record<ChangeMode, { name: string; icon: string; says: string }>> = {
  auto: {
    name: 'Auto',
    icon: 'zap',
    says: 'Changes to files are made at once. Unless you asked for it, iCode still asks about a change it cannot undo, or one that can make code run.',
  },
  ask: { name: 'Ask', icon: 'eye', says: 'iCode asks about each change to a file first.' },
};

/** How long a sheet that still asks for what it shows stays out of sight. The styles wait as long. */
const SHEET_WAITS_MS = 200;

/**
 * A small sheet that opens just above the message box. It closes when the
 * person presses Escape, presses anywhere else in the page, or moves the
 * cursor out of it. After Escape the cursor goes back to what opened it.
 * It stays open while the person is in another window.
 */
function Sheet({
  opener,
  onClose,
  waits = false,
  roomy = false,
  children,
}: {
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** What it shows is still asked for. */
  waits?: boolean;
  /** It has its full height, because more is still to come. */
  roomy?: boolean;
  children: ReactNode;
}): ReactNode {
  const sheet = useRef<HTMLDivElement>(null);
  // One that was in sight with its full height closes up in steps around what came.
  const [seen, setSeen] = useState(!waits);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSeen(true);
    }, SHEET_WAITS_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  // The latest one is called, and the listeners are set once.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const inside = (target: EventTarget | null): boolean =>
      target instanceof Node &&
      (sheet.current?.contains(target) === true || opener.current?.contains(target) === true);
    // A press on the opener is its own to handle: it closes the sheet.
    const elsewhere = (event: Event): void => {
      if (!inside(event.target)) {
        close.current();
      }
    };
    // Before anything else hears the key: Escape closes the sheet and does
    // nothing more, wherever the cursor is, also while a reply is running.
    const escape = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing) {
        // A line inside the sheet that is typed in is left first, by its own handler.
        if (event.target instanceof Element && event.target.closest('[data-own-escape]') !== null) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        close.current();
        opener.current?.focus();
      }
    };
    document.addEventListener('pointerdown', elsewhere);
    document.addEventListener('focusin', elsewhere);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', elsewhere);
      document.removeEventListener('focusin', elsewhere);
      document.removeEventListener('keydown', escape, true);
    };
  }, [opener]);
  return (
    <div
      ref={sheet}
      className={`${waits ? 'waits' : ''} ${roomy ? 'roomy' : ''} ${seen ? 'seen' : ''} sheet z-10 mx-3 mb-0.5 flex flex-col overflow-y-auto rounded-lg border border-[var(--vscode-editorWidget-border,var(--vscode-widget-border,transparent))] bg-[var(--vscode-editorWidget-background,var(--vscode-input-background))] text-[var(--vscode-editorWidget-foreground,var(--vscode-foreground))]`}
    >
      {children}
    </div>
  );
}

/** The two modes to choose from, each with what it does. The arrow keys move between them. */
function ModeMenu({
  mode,
  onPick,
}: {
  mode: ChangeMode;
  onPick: (mode: ChangeMode) => void;
}): ReactNode {
  return (
    <ChoiceMenu
      label="How changes are made"
      options={CHANGE_MODES}
      chosen={mode}
      words={MODES}
      onPick={onPick}
    />
  );
}

/**
 * A menu of a few choices, one of them chosen, each with its name and a
 * line on what it does. The arrow keys move between them; the cursor starts
 * on the chosen one.
 */
function ChoiceMenu<T extends string>({
  label,
  options,
  chosen,
  words,
  onPick,
}: {
  label: string;
  options: readonly T[];
  chosen: T;
  words: Readonly<Record<T, { name: string; icon: string; says: string }>>;
  onPick: (choice: T) => void;
}): ReactNode {
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    items.current[options.indexOf(chosen)]?.focus();
    // Only when the menu opens: the cursor is not moved under the person later.
  }, []);
  return (
    <div
      role="menu"
      aria-label={label}
      className="flex flex-col p-1"
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const at = items.current.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            (at + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          items.current[next]?.focus();
        }
      }}
    >
      {options.map((one, index) => (
        <button
          key={one}
          ref={(element) => {
            items.current[index] = element;
          }}
          type="button"
          role="menuitemradio"
          // Reached with the arrow keys. The Tab key leaves the menu, which closes it.
          tabIndex={-1}
          aria-checked={one === chosen}
          onClick={() => {
            onPick(one);
          }}
          className="sheet-item flex items-start gap-2 rounded px-2 py-1.5 text-left"
        >
          <Icon name={words[one].icon} className="mt-0.5" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span>{words[one].name}</span>
            <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
              {words[one].says}
            </span>
          </span>
          {one === chosen && <Icon name="check" className="mt-0.5" />}
        </button>
      ))}
    </div>
  );
}

/** The provider of a key of an earlier version, as a person reads it. */
const OLD_KEY_NAMES = { anthropic: 'Anthropic', 'openai-compatible': 'OpenAI or another server' };

const SMALL_BUTTON =
  'text-button rounded border border-[var(--vscode-widget-border,transparent)] px-2 py-0.5 text-[0.92em] hover:bg-[var(--vscode-toolbar-hoverBackground)]';

const FIELD =
  'rounded-md border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)] px-2 py-1 text-[var(--vscode-input-foreground)] outline-none placeholder:text-[var(--vscode-input-placeholderForeground)] focus:border-[var(--vscode-focusBorder)]';

/** The places a key that is not recognised can belong to, as a person reads them. */
const PLACE_NAMES: Record<KeyPlace, string> = {
  openai: 'OpenAI',
  ...(Object.fromEntries(
    Object.entries(KNOWN_SERVERS).map(([place, server]) => [place, server.name]),
  ) as Record<keyof typeof KNOWN_SERVERS, string>),
  // Groq and Grok sound alike. Grok is the model of xAI.
  xai: 'xAI (Grok)',
  'openai-server': 'Other OpenAI-compatible server',
  'anthropic-server': 'Other Anthropic-compatible server',
};

/**
 * Where a person types a new key. While it is typed, the form says where
 * the key will be sent. A key that is not recognised needs a place, and a
 * server needs its address. The extension checks all of it again.
 *
 * The key lives only in its field: the page keeps no copy of it, and the
 * field is emptied when the key is passed on.
 */
function KeyForm({
  taken,
  onSave,
  onCancel,
}: {
  /** The hosts that already have a saved key. */
  taken: readonly string[];
  onSave: (key: string, place?: KeyPlace, address?: string, name?: string) => void;
  onCancel: () => void;
}): ReactNode {
  const key = useRef<HTMLInputElement>(null);
  // What is said of the key that is typed, and whether its place is known. Never a part of it.
  const [said, setSaid] = useState<{ words: string; ok: boolean; known: boolean; host?: string }>({
    words: '',
    ok: false,
    known: false,
  });
  const [name, setName] = useState('');
  const [place, setPlace] = useState<KeyPlace | undefined>(undefined);
  const [address, setAddress] = useState('');
  useEffect(() => {
    key.current?.focus();
  }, []);
  const asksPlace = said.ok && !said.known;
  // A place of its own has its address. Another server needs one typed.
  const fixed = asksPlace && place !== undefined ? placeAddress(place) : undefined;
  const server = asksPlace && place !== undefined && fixed === undefined;
  const typedAddress = address.trim();
  const wrong = server && typedAddress !== '' ? addressProblem(typedAddress) : undefined;
  const placed =
    said.ok &&
    (said.known || fixed !== undefined || (server && typedAddress !== '' && wrong === undefined));
  // Where the key will go, once that is known.
  const host = !placed
    ? undefined
    : said.known
      ? said.host
      : fixed !== undefined
        ? hostOf(fixed)
        : hostOf(writtenAddress(typedAddress));
  // A name is offered only for a further key of a place: the first needs none to be told apart.
  const further = host !== undefined && taken.includes(host);
  const typedName = further ? name.trim() : '';
  const badName = typedName === '' || host === undefined ? undefined : nameProblem(typedName, host);
  const ready = placed && badName === undefined;
  const named = typedName === '' ? undefined : typedName;
  const save = (): void => {
    const field = key.current;
    if (field === null || !ready) {
      return;
    }
    const value = field.value;
    field.value = '';
    if (said.known) {
      onSave(value, undefined, undefined, named);
    } else if (server) {
      onSave(value, place, typedAddress, named);
    } else {
      onSave(value, place, undefined, named);
    }
  };
  const onEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      // Never a message sent by the form around the sheet.
      event.preventDefault();
      save();
    }
  };
  return (
    <div
      role="group"
      aria-label="Add a key"
      className="flex flex-col gap-2 p-2.5"
      onKeyDown={(event) => {
        // Enter in a field of this form never sends the message of the form around it.
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault();
        }
      }}
    >
      <label className="flex flex-col gap-1">
        <span>Add a key</span>
        <input
          ref={key}
          type="password"
          placeholder="Paste your API key"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            const now = keyWords(event.target.value);
            const owner = now.ok ? keyOwner(event.target.value) : undefined;
            const server = now.ok ? keyServer(event.target.value) : undefined;
            const own =
              owner === 'anthropic'
                ? ANTHROPIC_ADDRESS
                : owner === 'openai'
                  ? OPENAI_ADDRESS
                  : server === undefined
                    ? undefined
                    : KNOWN_SERVERS[server].address;
            setSaid({
              ...now,
              known: own !== undefined,
              ...(own === undefined ? {} : { host: hostOf(own) }),
            });
          }}
          onKeyDown={onEnter}
          className={FIELD}
        />
      </label>
      <p
        role="status"
        className={`text-[0.92em] ${said.words !== '' && !said.ok ? 'text-[var(--vscode-errorForeground)]' : 'text-[var(--vscode-descriptionForeground)]'}`}
      >
        {said.words === '' ? 'Stored in the secret storage of the editor.' : said.words}
      </p>
      {asksPlace && (
        <fieldset className="grid grid-cols-2 gap-x-2 gap-y-1">
          <legend className="sr-only">The provider of the key</legend>
          {KEY_PLACES.map((one) => (
            <label
              key={one}
              // The two kinds of other server have long names, and a line each.
              className={`flex min-w-0 items-center gap-1.5 ${one.endsWith('-server') ? 'col-span-2' : ''}`}
            >
              <input
                type="radio"
                name="key-place"
                checked={place === one}
                onChange={() => {
                  setPlace(one);
                }}
              />
              {PLACE_NAMES[one]}
            </label>
          ))}
          {/* Always in the page, so that a screen reader says what comes into it. */}
          <p
            role="status"
            className="col-span-2 text-[0.92em] text-[var(--vscode-descriptionForeground)]"
          >
            {fixed === undefined ? '' : `Sent only to ${hostOf(fixed)}.`}
          </p>
          {server && (
            <div className="col-span-2 flex flex-col gap-1">
              <input
                type="text"
                aria-label="Address of the server"
                placeholder="https://"
                autoComplete="off"
                spellCheck={false}
                value={address}
                onChange={(event) => {
                  setAddress(event.target.value);
                }}
                onKeyDown={onEnter}
                className={FIELD}
              />
              {typedAddress !== '' && (
                <p
                  role="status"
                  className={`text-[0.92em] ${wrong === undefined ? 'text-[var(--vscode-descriptionForeground)]' : 'text-[var(--vscode-errorForeground)]'}`}
                >
                  {wrong ?? `Sent only to ${hostOf(writtenAddress(typedAddress))}.`}
                </p>
              )}
            </div>
          )}
        </fieldset>
      )}
      {further && (
        <label className="flex flex-col gap-1">
          <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
            Another key for {host}. Name (optional)
          </span>
          <input
            type="text"
            aria-label="Name of the key"
            autoComplete="off"
            spellCheck={false}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
            onKeyDown={onEnter}
            className={FIELD}
          />
          {badName !== undefined && (
            <span role="status" className="text-[0.92em] text-[var(--vscode-errorForeground)]">
              {badName}
            </span>
          )}
        </label>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="text-button rounded-md px-2.5 py-1 hover:bg-[var(--vscode-toolbar-hoverBackground)]"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!ready}
          onClick={save}
          className="text-button rounded-md bg-[var(--vscode-button-background)] px-2.5 py-1 text-[var(--vscode-button-foreground)] hover:bg-[var(--vscode-button-hoverBackground)] disabled:cursor-default disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </div>
  );
}

/**
 * One line of text typed in the list of keys: a name, or an address. What
 * is wrong with it is said below it, and it is passed on only when nothing is.
 */
function TextLine({
  label,
  start,
  placeholder,
  problem,
  fine,
  action,
  onDone,
  onCancel,
}: {
  label: string;
  start: string;
  placeholder?: string;
  problem: (typed: string) => string | undefined;
  fine?: (typed: string) => string;
  action: string;
  onDone: (typed: string) => void;
  onCancel: () => void;
}): ReactNode {
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState(start);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const wrong = typed.trim() === '' ? undefined : problem(typed);
  const ready = typed.trim() !== '' && wrong === undefined;
  const says = wrong ?? (ready ? fine?.(typed) : undefined);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1 px-1 py-1">
      <div className="flex items-center gap-1">
        <input
          ref={field}
          type="text"
          aria-label={label}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
          }}
          data-own-escape
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === 'Enter') {
              // Never a message sent by the form around the sheet.
              event.preventDefault();
              if (ready) {
                onDone(typed.trim());
              }
            } else if (event.key === 'Escape') {
              // Only this line is left. The list stays.
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
          className={`${FIELD} min-w-0 flex-1`}
        />
        <IconButton
          label={action}
          icon="check"
          disabled={!ready}
          onClick={() => {
            onDone(typed.trim());
          }}
        />
        <IconButton label="Cancel" icon="close" onClick={onCancel} />
      </div>
      {says !== undefined && (
        <p
          role="status"
          className={`text-[0.92em] ${wrong === undefined ? 'text-[var(--vscode-descriptionForeground)]' : 'text-[var(--vscode-errorForeground)]'}`}
        >
          {says}
        </p>
      )}
    </div>
  );
}

/**
 * The saved keys of the person. A tick takes the models of a key into the
 * list of models; the model picked there decides which key is used. The page
 * is told a name and a host of each, and never any part of a key.
 */
function KeyList({
  keys,
  says,
  store,
}: {
  keys: KeysNote;
  /** Why the keys are not listed, when they are not. */
  says?: string | undefined;
  store: ChatStore;
}): ReactNode {
  // The key that is being named, and the earlier key an address is being typed for.
  const [naming, setNaming] = useState<string | null>(null);
  // When a name was saved or left, the cursor goes back to the line of that key.
  const rows = useRef<HTMLUListElement>(null);
  const named = useRef<string | null>(null);
  useEffect(() => {
    if (naming !== null) {
      named.current = naming;
    } else if (named.current !== null) {
      const id = named.current;
      named.current = null;
      rows.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(id)}"]`)?.focus();
    }
  }, [naming]);
  const [placing, setPlacing] = useState<string | null>(null);
  const found = keys.found ?? [];
  const local = keys.local ?? [];
  return (
    <div className="flex flex-col p-1">
      {says !== undefined && (
        <p role="status" className="px-2 py-1.5 text-[var(--vscode-descriptionForeground)]">
          {says}
        </p>
      )}
      {says === undefined &&
        keys.items.length === 0 &&
        keys.old.length === 0 &&
        found.every((line) => line.problem !== undefined) &&
        local.every((line) => line.needsKey === true) && (
          <p className="px-2 py-1.5 text-[var(--vscode-descriptionForeground)]">
            No key is saved yet.
          </p>
        )}
      {keys.items.length > 0 && (
        <ul ref={rows} aria-label="Saved keys" className="flex flex-col">
          {keys.items.map((item) => (
            <li key={item.id} className="group flex items-center gap-0.5">
              {item.waiting !== undefined ? (
                <>
                  <span className="flex min-w-0 flex-1 flex-col px-2 py-1.5 opacity-70">
                    <span className="truncate">{item.label}</span>
                    <span className="break-all text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                      {item.waiting}
                    </span>
                  </span>
                  <IconButton
                    label={`Remove ${item.label}`}
                    icon="trash"
                    onClick={() => {
                      store.removeKey(item.id);
                    }}
                  />
                </>
              ) : naming === item.id ? (
                <TextLine
                  label={`Name of ${item.label}`}
                  start={item.label}
                  problem={(typed) => nameProblem(typed, item.place)}
                  action="Save the name"
                  onDone={(name) => {
                    setNaming(null);
                    store.renameKey(item.id, name);
                  }}
                  onCancel={() => {
                    setNaming(null);
                  }}
                />
              ) : (
                <>
                  {/* A tick takes the models of the key into the list of models. The model picked decides the key that is used. */}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={item.hidden !== true}
                    data-key={item.id}
                    title={
                      item.hidden === true
                        ? 'Show the models of this key'
                        : 'Leave the models of this key out'
                    }
                    onClick={() => {
                      store.showKey(item.id, item.hidden === true);
                    }}
                    className="sheet-item flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left"
                  >
                    <span className="flex w-4 shrink-0 justify-center">
                      {item.hidden !== true && <Icon name="check" />}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">
                        {item.label}
                        {/* Which key a reply is sent with, in words beside the name. */}
                        {item.inUse === true && keys.items.length > 1 && (
                          <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                            {' '}
                            (in use)
                          </span>
                        )}
                      </span>
                      {/* A server that goes by its host is not named twice. */}
                      {(item.place !== item.label ||
                        item.from !== undefined ||
                        item.keyless === true) && (
                        <span className="break-all text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                          {item.from !== undefined
                            ? `${item.place}, from ${item.from}`
                            : item.keyless === true
                              ? `${item.place}, no key needed`
                              : item.place}
                        </span>
                      )}
                    </span>
                  </button>
                  {/* Both shown when the pointer or the keyboard is on the line, so the list reads as names. */}
                  <span className="flex gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                    <IconButton
                      label={`Rename ${item.label}`}
                      icon="edit"
                      onClick={() => {
                        setNaming(item.id);
                      }}
                    />
                    <IconButton
                      label={`Remove ${item.label}`}
                      icon="trash"
                      onClick={() => {
                        store.removeKey(item.id);
                      }}
                    />
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {found.length + local.length > 0 && (
        <div
          role="group"
          aria-label={
            keys.remote === true ? 'Found on the remote machine' : 'Found on this computer'
          }
          className="mt-1 flex flex-col gap-1 border-t border-[var(--vscode-widget-border,transparent)] px-2 pt-2 pb-1"
        >
          <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
            {keys.remote === true ? 'Found on the remote machine' : 'Found on this computer'}.
            {found.length > 0 && ' Keys are read when VS Code starts.'}
          </span>
          {local.map((line) => (
            <div key={line.port} className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{line.label}</span>
                <span className="break-words text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                  {line.needsKey === true
                    ? `${line.place} needs a key.`
                    : `${line.place}, no key needed`}
                </span>
              </span>
              {line.needsKey !== true && (
                <button
                  type="button"
                  aria-label={`Use ${line.label}`}
                  className={SMALL_BUTTON}
                  onClick={() => {
                    store.useLocal(line.port);
                  }}
                >
                  Use
                </button>
              )}
            </div>
          ))}
          {found.map((line) => (
            <div key={line.variable} className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{line.label ?? line.variable}</span>
                <span className="break-words text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                  {line.problem ??
                    `${line.variable}, sent only to ${line.place ?? ''}${line.base === undefined ? '' : ` (set by ${line.base})`}`}
                </span>
              </span>
              {line.problem === undefined && (
                <button
                  type="button"
                  aria-label={`Use ${line.label ?? line.variable} from ${line.variable}`}
                  className={SMALL_BUTTON}
                  onClick={() => {
                    store.useFoundKey(line.variable);
                  }}
                >
                  Use
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {keys.old.map((old) => (
        <div
          key={old.provider}
          role="group"
          aria-label={`Key from an earlier version, ${OLD_KEY_NAMES[old.provider]}`}
          className="mt-1 flex flex-col gap-1 border-t border-[var(--vscode-widget-border,transparent)] px-2 pt-2 pb-1"
        >
          <span>Key from an earlier version ({OLD_KEY_NAMES[old.provider]})</span>
          <div className="flex flex-wrap gap-1">
            {old.suggested !== undefined && (
              <button
                type="button"
                className={SMALL_BUTTON}
                onClick={() => {
                  store.keepOldKey(old.provider, 'suggested');
                }}
              >
                Use with {old.suggested}
              </button>
            )}
            {old.suggested !== old.own && (
              <button
                type="button"
                className={SMALL_BUTTON}
                onClick={() => {
                  store.keepOldKey(old.provider, 'own');
                }}
              >
                Use with {old.own}
              </button>
            )}
            <button
              type="button"
              className={SMALL_BUTTON}
              onClick={() => {
                setPlacing(old.provider);
              }}
            >
              Other address
            </button>
            <button
              type="button"
              className={SMALL_BUTTON}
              onClick={() => {
                store.removeOldKey(old.provider);
              }}
            >
              Remove
            </button>
          </div>
          {placing === old.provider && (
            <TextLine
              label="Address of the server"
              start=""
              placeholder="https://"
              problem={addressProblem}
              fine={(typed) => `Sent only to ${hostOf(writtenAddress(typed))}.`}
              action="Use"
              onDone={(address) => {
                setPlacing(null);
                store.keepOldKey(old.provider, 'other', address);
              }}
              onCancel={() => {
                setPlacing(null);
              }}
            />
          )}
        </div>
      ))}
      <button
        type="button"
        onClick={() => {
          store.addKey();
        }}
        className="sheet-item mt-1 flex items-center gap-2 rounded px-2 py-1.5 text-left"
      >
        <Icon name="add" />
        Add a key
      </button>
    </div>
  );
}

/** What a search finds: the letters typed, anywhere in a name or an id, in any case. */
function matchingModels(items: readonly ModelLine[], query: string): readonly ModelLine[] {
  const wanted = query.trim().toLowerCase();
  return wanted === ''
    ? items
    : items.filter(
        (item) =>
          item.id.toLowerCase().includes(wanted) ||
          (item.name?.toLowerCase().includes(wanted) ?? false),
      );
}

/** Each level as it is drawn, and in full for a hint and a screen reader. */
const LEVEL_WORDS: Readonly<Record<Level | 'default', { word: string; full: string }>> = {
  default: { word: 'Default', full: 'Default' },
  low: { word: 'Low', full: 'Low' },
  medium: { word: 'Medium', full: 'Medium' },
  high: { word: 'High', full: 'High' },
  xhigh: { word: 'Extra', full: 'Extra high' },
  max: { word: 'Max', full: 'Max' },
};

const LEVELS_HINT = 'How much it thinks. More is slower and can cost more.';

/** The level the button of the message box shows: the one chosen, unless the model does not have it. */
function levelInUse(access: ModelAccess | null): Level | undefined {
  return access?.level !== undefined && access.levels?.includes(access.level) !== false
    ? access.level
    : undefined;
}

/** The levels of a model in one line, its own default first. */
function LevelLine({
  levels,
  chosen,
  onPick,
}: {
  levels: readonly Level[];
  chosen: Level | 'default';
  onPick: (level: Level | 'default') => void;
}): ReactNode {
  return (
    <div role="group" aria-label={LEVELS_HINT} className="level-line">
      {(['default', ...levels] as const).map((level) => {
        const { word, full } = LEVEL_WORDS[level];
        return (
          <button
            key={level}
            type="button"
            aria-label={full}
            aria-pressed={level === chosen}
            title={word === full ? LEVELS_HINT : `${full}. ${LEVELS_HINT}`}
            data-word={word}
            className="level"
            onClick={(event) => {
              // The second click of a double click on a model lands here, once its levels came up.
              if (event.detail <= 1) {
                onPick(level);
              }
            }}
          >
            {word}
          </button>
        );
      })}
    </div>
  );
}

/** Tells a model of the list apart: by its id and the key it is of. */
const markOf = (line: ModelLine): string => `${line.key ?? ''} ${line.id}`;

/**
 * The models of the provider with a line to search them. A name that is
 * typed and is not the id of a listed model can be used as it is: a server
 * need not list what it runs. The cursor stays in the search line. The
 * arrow keys up and down move the highlight, and left and right change the
 * level of the highlighted model, which counts once the model is picked.
 */
function ModelList({
  models,
  access,
  onPick,
}: {
  models: ModelsNote;
  access: ModelAccess | null;
  onPick: (id: string, choice: PickedModel) => void;
}): ReactNode {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  // The highlight follows a model, by its id: a list that comes again must not move it to another.
  const [moved, setMoved] = useState<string | null>(null);
  useEffect(() => {
    search.current?.focus();
  }, []);
  // The level the arrow keys moved a model to, until it is picked.
  const [leveled, setLeveled] = useState<{ mark: string; level: Level | 'default' } | null>(null);
  const listed = models.state === 'ready' ? models.items : [];
  // With the models of several saved keys, each key keeps its own together.
  const groups = models.state === 'ready' && models.groups !== undefined ? models.groups : [];
  // A name that is typed goes to the key in use. Without one, none is offered.
  const typedFor = groups.find((group) => group.inUse === true);
  // The model in use has its line, and with it its levels, also where the
  // provider does not list it.
  const unlisted: ModelLine | undefined =
    models.state !== 'loading' &&
    access?.id !== undefined &&
    !listed.some((item) => item.inUse === true)
      ? {
          id: access.id,
          inUse: true,
          ...(access.model === undefined || access.model === access.id
            ? {}
            : { name: access.model }),
          ...(typedFor === undefined ? {} : { key: typedFor.id }),
        }
      : undefined;
  const items = unlisted === undefined ? listed : [unlisted, ...listed];
  // What the engine says of the model in use is newer than the list.
  const live = (line: ModelLine): ModelAccess | undefined =>
    line.inUse === true && access !== null && line.id === access.id ? access : undefined;
  const levelsOf = (line: ModelLine | undefined): readonly Level[] =>
    line === undefined ? [] : (live(line)?.levels ?? line.levels ?? []);
  const levelOf = (line: ModelLine, mark: string): Level | 'default' => {
    if (leveled?.mark === mark) {
      return leveled.level;
    }
    const kept = (live(line) ?? line).level;
    return kept !== undefined && levelsOf(line).includes(kept) ? kept : 'default';
  };
  const typed = query.trim();
  // The models usually chosen come first and alone. The others are one
  // press away, and a search looks through all of them.
  const [all, setAll] = useState(false);
  const apart = items.filter((item) => item.shelf !== undefined && item.inUse !== true).length;
  // With nothing else to show, the others are the list.
  const wide = all || typed !== '' || apart === items.length;
  // The models usually chosen stay on top, then the older ones, then the rest.
  const rank = (line: ModelLine): number =>
    line.shelf === undefined ? 0 : line.shelf === 'older' ? 1 : 2;
  // The model in use is on top when the list opens. It keeps that place while
  // the list is open: another pick must not change the order under the pointer.
  // Decided once, also when no model is in use yet.
  const [first, setFirst] = useState<string | null>();
  if (first === undefined && models.state === 'ready') {
    const inUse = items.find((item) => item.inUse === true);
    setFirst(inUse === undefined ? null : markOf(inUse));
  }
  const places = new Map(groups.map((group, place) => [group.id, place]));
  const groupOf = (line: ModelLine): number => places.get(line.key ?? '') ?? -1;
  const found = matchingModels(items, query)
    .filter(
      (line) => wide || line.shelf === undefined || line.inUse === true || markOf(line) === first,
    )
    .map((line, place) => ({ line, place }))
    .sort(
      (one, other) =>
        groupOf(one.line) - groupOf(other.line) ||
        Number(markOf(other.line) === first) - Number(markOf(one.line) === first) ||
        rank(one.line) - rank(other.line) ||
        one.place - other.place,
    )
    .map(({ line }) => line);
  // A model is told apart by its id and the key it is of.
  const rows: readonly { id: string; mark: string; line?: ModelLine }[] = [
    ...found.map((line) => ({ id: line.id, mark: markOf(line), line })),
    // Only when nothing listed matches, and what is typed can be an id.
    ...(typed !== '' &&
    found.every((line) => line === unlisted && line.id !== typed) &&
    !/\s/.test(typed) &&
    (groups.length === 0 || typedFor !== undefined)
      ? [{ id: typed, mark: 'typed' }]
      : []),
  ];
  /** The group a row is of, by its place. A typed name is of none. */
  const groupAt = (place: number): number => {
    const line = rows[place]?.line;
    return line === undefined ? groups.length : groupOf(line);
  };
  /**
   * The names of the keys that stand before a row: its own when it is the
   * first of its key, and any key before it that could not be listed.
   */
  const heads = (index: number): ReactNode =>
    groups
      .slice(
        index === 0 ? 0 : groupAt(index - 1) + 1,
        Math.min(groupAt(index), groups.length - 1) + 1,
      )
      .filter((group) => group.words !== undefined || group.id === rows[index]?.line?.key)
      .map((group) => (
        <li
          key={`group ${group.id}`}
          role="presentation"
          className="px-3 pt-1.5 pb-0.5 text-[0.92em] text-[var(--vscode-descriptionForeground)]"
        >
          {group.label}
          {group.words !== undefined && `: ${group.words}`}
        </li>
      ));
  // Until the person moves it, the highlight is on the name they typed when
  // it can be used, else on the model in use, or on the first line.
  const start = Math.max(
    0,
    rows.findIndex((row) => row.line === undefined),
    rows.findIndex((row) => row.line?.inUse === true),
  );
  const kept = moved === null ? -1 : rows.findIndex((row) => row.mark === moved);
  const highlighted = Math.min(kept === -1 ? start : kept, rows.length - 1);
  const active = rows[highlighted];
  const activeLevels = levelsOf(active?.line);
  const pick = (row: (typeof rows)[number], stay: boolean): void => {
    const level = leveled?.mark === row.mark ? leveled.level : undefined;
    onPick(row.id, {
      ...(row.line?.key === undefined ? {} : { key: row.line.key }),
      ...(level === undefined ? {} : { level }),
      ...(stay ? { stay } : {}),
    });
  };
  // The levels come up under a model once it is in use, so they are brought
  // into view then too. The model itself comes last: it matters more.
  const levelsShown = active?.line?.inUse === true && activeLevels.length > 0;
  useEffect(() => {
    const row = document.getElementById(`model-row-${String(highlighted)}`);
    if (levelsShown) {
      row?.nextElementSibling?.scrollIntoView({ block: 'nearest' });
    }
    row?.scrollIntoView({ block: 'nearest' });
  }, [highlighted, rows.length, levelsShown]);
  return (
    <>
      <input
        ref={search}
        type="text"
        role="combobox"
        aria-label="Search models or type a model name"
        aria-controls="model-rows"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-activedescendant={
          active === undefined ? undefined : `model-row-${String(highlighted)}`
        }
        placeholder="Search, or type a model name"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setMoved(null);
          setLeveled(null);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (rows.length > 0) {
              const step = event.key === 'ArrowDown' ? 1 : -1;
              setMoved(rows[(highlighted + step + rows.length) % rows.length]?.mark ?? null);
              setLeveled(null);
            }
          } else if (
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
            // With something typed these keys move the cursor in it.
            query === '' &&
            active?.line !== undefined &&
            activeLevels.length > 0
          ) {
            event.preventDefault();
            const choices = ['default', ...activeLevels] as const;
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const level = choices[choices.indexOf(levelOf(active.line, active.mark)) + step];
            if (level !== undefined) {
              setLeveled({ mark: active.mark, level });
            }
          } else if (event.key === 'Enter') {
            // Never a message sent by the form around the sheet.
            event.preventDefault();
            // A key still held down from sending a message chooses nothing.
            if (active !== undefined && !event.repeat) {
              pick(active, false);
            }
          }
        }}
        className="m-1.5 rounded-md border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)] px-2 py-1 text-[var(--vscode-input-foreground)] outline-none placeholder:text-[var(--vscode-input-placeholderForeground)] focus:border-[var(--vscode-focusBorder)]"
      />
      <p
        role="status"
        className="px-3 pb-1 text-[0.92em] text-[var(--vscode-descriptionForeground)]"
      >
        {models.state === 'loading'
          ? 'Asking the provider for its models'
          : models.state === 'failed'
            ? `${models.words} You can type a model name.`
            : listed.length === 0
              ? 'The provider listed no models. You can type a model name.'
              : models.more === true
                ? 'The provider has more models than are listed. You can type a name.'
                : rows.length === 0
                  ? 'No model matches.'
                  : ''}
      </p>
      {/* The line of the model does not change its place, so the new level is said here. */}
      <p aria-live="polite" className="sr-only">
        {leveled === null ? '' : LEVEL_WORDS[leveled.level].full}
      </p>
      <ul
        id="model-rows"
        role="listbox"
        aria-label="Models"
        // The place its words for screen readers are held in, so they do not stretch the sheet.
        className="relative min-h-0 overflow-y-auto pb-1"
      >
        {rows.map((row, index) => (
          <Fragment key={row.mark}>
            {heads(index)}
            <li
              id={`model-row-${String(index)}`}
              role="option"
              aria-selected={index === highlighted}
              className="history-item flex cursor-pointer items-baseline gap-2 px-3 py-1"
              onClick={(event) => {
                // The second click of a double click picks nothing: the rows have moved.
                if (event.detail > 1) {
                  return;
                }
                // Another model with levels shows them now, for a level to be picked too.
                const stay = row.line?.inUse !== true && levelsOf(row.line).length > 0;
                pick(row, stay);
                if (stay) {
                  setMoved(row.mark);
                  setLeveled(null);
                  search.current?.focus();
                }
              }}
            >
              {row.line === undefined ? (
                <span className="truncate pl-6">
                  Use the name "{row.id}"{typedFor === undefined ? '' : ` with ${typedFor.label}`}
                </span>
              ) : (
                <>
                  {/* A tick marks the model in use, as it marks the key in use. */}
                  <span className="flex w-4 shrink-0 justify-center self-center">
                    {row.line.inUse === true && <Icon name="check" />}
                  </span>
                  <span className="truncate">{row.line.name ?? row.line.id}</span>
                  {row.line.inUse === true && <span className="sr-only">, in use, </span>}
                  {/* The name of the key is a heading for the eye. The words say it of each model. */}
                  {groups.length > 0 && (
                    <span className="sr-only">, of {groups[groupOf(row.line)]?.label ?? ''}, </span>
                  )}
                  <span className="history-description min-w-0 flex-1 truncate text-[0.92em] text-[var(--vscode-descriptionForeground)]">
                    {[
                      // Why a model is apart comes first: a long id is cut at its end.
                      ...(row.line.shelf === 'other' ? ['not for chat'] : []),
                      ...(row.line.retires !== undefined
                        ? [`retires ${row.line.retires}`]
                        : row.line.shelf === 'older'
                          ? ['older']
                          : []),
                      ...(row.line.name === undefined ? [] : [row.line.id]),
                    ].join(', ')}
                  </span>
                  {levelsOf(row.line).length > 0 && (
                    <span className="sr-only">
                      , how much it thinks: {LEVEL_WORDS[levelOf(row.line, row.mark)].full}
                      {query === '' && ', the left and right arrow keys change it'}
                    </span>
                  )}
                  {/* The model in use has its levels in a line of their own. */}
                  {row.line.inUse !== true &&
                    levelsOf(row.line).length > 0 &&
                    (index === highlighted || levelOf(row.line, row.mark) !== 'default') && (
                      <span aria-hidden="true" className="soft-word shrink-0">
                        {LEVEL_WORDS[levelOf(row.line, row.mark)].word}
                      </span>
                    )}
                </>
              )}
            </li>
            {row.line?.inUse === true && levelsOf(row.line).length > 0 && (
              <li role="presentation" className="level-room">
                <LevelLine
                  levels={levelsOf(row.line)}
                  chosen={levelOf(row.line, row.mark)}
                  onPick={(level) => {
                    onPick(row.id, {
                      ...(row.line?.key === undefined ? {} : { key: row.line.key }),
                      level,
                    });
                  }}
                />
              </li>
            )}
          </Fragment>
        ))}
        {heads(rows.length)}
      </ul>
      {apart > 0 && apart < items.length && typed === '' && (
        <button
          type="button"
          aria-expanded={all}
          aria-controls="model-rows"
          onClick={() => {
            setAll(!all);
            setMoved(null);
            search.current?.focus();
          }}
          className="text-button mx-1.5 mb-1.5 rounded-md px-1.5 py-1 text-left text-[0.92em] text-[var(--vscode-descriptionForeground)] hover:bg-[var(--vscode-toolbar-hoverBackground)]"
        >
          {all ? 'Fewer models' : `Older and other models (${String(apart)})`}
        </button>
      )}
    </>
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
              className="text-button composer-choice mr-auto flex shrink-0 items-center gap-1"
            >
              <Icon name={MODES[state.mode].icon} />
              <span className="choice-word">{MODES[state.mode].name}</span>
            </button>
          )}
          {/*
            Its room is there before it is, and what it says grows into the
            free part of the row: the name of the model never moves for it.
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
