import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type KeysNote,
  type Level,
  type ModelAccess,
  type ModelLine,
  type ModelsNote,
  type PickedModel,
  type RulesLine,
  usedTools,
} from '../../src/panelProtocol';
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
