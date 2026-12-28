import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  CHANGE_MODES,
  EFFORTS,
  type Effort,
  type ChangeAnswer,
  type ChangeMode,
  type ChangeNote,
  type CommandNote,
  type ChangesNote,
  type DiscardQuestion,
  type KeysNote,
  keyOwner,
  type ModelLine,
  type ModelsNote,
  type ChatEntry,
  type ReplyPart,
  type RulesLine,
  type ThinkingNote,
  type ToolNote,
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
import { CopyButton } from './copy';
import { diffRows, linePieces } from './diffLines';
import { Markdown } from './markdown';
import { ContextMeter } from './meter';
import { peekOf } from './peekRows';
import { type ChatState, type ChatStore, type PendingThinking, askedCommand } from './store';
import {
  composerTakesFocus,
  endNote,
  enterKey,
  failureNote,
  headline,
  stopsReply,
  thoughtNote,
} from './timing';
import {
  type ReplyBlock,
  type StretchItem,
  type ThinkingBlock,
  atWorkParts,
  betweenWords,
  goingWords,
  isAsked,
  seenStep,
  stretchWords,
  stretchesOf,
  waitsForAnswer,
  wantsWords,
} from './stretches';
import { plainOutput, toolLine } from './toolWords';
import { Clock, NowLine, PeekView, Pieces } from './work';

/** One of VS Code's own icons. */
function Icon({ name, className = '' }: { name: string; className?: string }): ReactNode {
  return <span aria-hidden="true" className={`codicon codicon-${name} ${className}`} />;
}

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
              <Settled
                words={goingWords(state.pending.parts.filter((part) => part.kind === 'tool'))}
              />
            )))
          : ''}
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
        <p className="px-4 pb-2 text-[0.9em] text-[var(--vscode-descriptionForeground)]">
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
    <p className="px-4 pb-2 text-[0.9em] text-[var(--vscode-descriptionForeground)]">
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
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-[var(--vscode-descriptionForeground)]">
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

function Thread({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useFollow(scroller, content, state.pending?.id);
  // Once the outcome of a request is drawn, the view reports what it shows,
  // read from the page. It waits two frames, so that parts drawn after the
  // first commit, such as code blocks, are included. An outcome whose entry
  // is not on the page is reported as not displayed.
  const drawn = useRef(new Map<number, HTMLElement>());
  const { toReport } = state;
  useEffect(() => {
    if (toReport.length === 0) {
      return undefined;
    }
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        for (const { id, index } of toReport) {
          const element = drawn.current.get(index);
          if (element === undefined) {
            store.reportNotShown(id);
          } else {
            store.reportShown(id, element.textContent);
          }
        }
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [store, toReport]);
  const register = useCallback((index: number, element: HTMLElement | null) => {
    if (element === null) {
      drawn.current.delete(index);
    } else {
      drawn.current.set(index, element);
    }
  }, []);
  const { pending } = state;
  const asked = pending?.text;
  // Kept as it is while the reply grows, so it is not drawn again each time.
  const question = useMemo(
    (): ChatEntry | undefined => (asked === undefined ? undefined : { kind: 'user', text: asked }),
    [asked],
  );
  // The message being answered and its reply stand where their entries will.
  const shown: readonly (ChatEntry | LiveReply)[] =
    pending === null || question === undefined
      ? state.entries
      : [
          ...state.entries,
          question,
          {
            kind: 'live',
            text: pending.reply,
            parts: pending.parts,
            thinking: pending.thinking,
            startedAt: pending.startedAt,
          },
        ];
  return (
    <div
      ref={scroller}
      className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-2"
      role="log"
      aria-label="Conversation"
      aria-busy={pending !== null}
      {...follow}
    >
      <div ref={content} className="flex flex-col gap-3">
        {shown.map((entry, index) => (
          <Entry key={index} index={index} entry={entry} store={store} register={register} />
        ))}
      </div>
    </div>
  );
}

/**
 * Keeps the end of the conversation in sight while it grows, by whatever
 * grows in it, until the person moves up to read: from then on the page
 * stays where they put it. It follows again once they are back at the end,
 * or send a message.
 */
function useFollow(
  scroller: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
  request: number | undefined,
): {
  readonly onScroll: () => void;
  readonly onWheel: (event: { readonly deltaY: number }) => void;
} {
  const following = useRef(true);
  const before = useRef(0);
  const toEnd = useCallback((): void => {
    const element = scroller.current;
    if (element !== null && following.current) {
      element.scrollTop = element.scrollHeight;
      before.current = element.scrollTop;
    }
  }, [scroller]);
  useLayoutEffect(() => {
    if (request !== undefined) {
      following.current = true;
      toEnd();
    }
  }, [request, toEnd]);
  useLayoutEffect(() => {
    toEnd();
    // Told before the page is painted, so the end never shows out of place.
    const sizes = new ResizeObserver(toEnd);
    for (const element of [scroller.current, content.current]) {
      if (element !== null) {
        sizes.observe(element);
      }
    }
    return () => {
      sizes.disconnect();
    };
  }, [scroller, content, toEnd]);
  return {
    onScroll: () => {
      const element = scroller.current;
      if (element === null) {
        return;
      }
      const below = element.scrollHeight - element.scrollTop - element.clientHeight;
      if (below < 2 || (below < 24 && element.scrollTop > before.current)) {
        following.current = true;
      } else if (element.scrollTop < before.current) {
        following.current = false;
      }
      before.current = element.scrollTop;
    },
    // A turn of the wheel upwards counts at once, also when text that comes
    // in the same moment would bring the end back.
    onWheel: ({ deltaY }) => {
      const element = scroller.current;
      if (deltaY < 0 && element !== null && element.scrollTop > 0) {
        following.current = false;
      }
    },
  };
}

/** The reply that is being written, drawn in the place its entry will take. */
interface LiveReply {
  readonly kind: 'live';
  readonly text: string;
  readonly parts: readonly ReplyPart[];
  readonly thinking: readonly PendingThinking[];
  readonly startedAt: number;
}

/** One entry of the conversation. Only the one that changed is drawn again. */
const Entry = memo(function Entry({
  index,
  entry,
  store,
  register,
}: {
  index: number;
  entry: ChatEntry | LiveReply;
  store: ChatStore;
  /** Receives the element that shows the entry's outcome. */
  register: (index: number, element: HTMLElement | null) => void;
}): ReactNode {
  const shownRef = useCallback(
    (element: HTMLElement | null) => {
      register(index, element);
    },
    [index, register],
  );
  if (entry.kind === 'user') {
    return <UserMessage text={entry.text} />;
  }
  if (entry.kind === 'notice') {
    return (
      <p ref={shownRef} className="text-[var(--vscode-descriptionForeground)]">
        {entry.text}
      </p>
    );
  }
  if (entry.kind === 'error') {
    const failed = failureNote(entry.elapsedMs);
    return (
      <div className="flex flex-col gap-1">
        <p ref={shownRef} className="text-[var(--vscode-errorForeground)]">
          {entry.text}
        </p>
        {failed !== undefined && <EndNote text={failed} />}
      </div>
    );
  }
  // A reply is drawn by the same component while it is written and once it
  // has ended, in the same place, so what the person opened stays open.
  if (entry.kind === 'live') {
    return (
      <Reply
        text={entry.text}
        parts={entry.parts}
        thinking={entry.thinking}
        startedAt={entry.startedAt}
        store={store}
        shownRef={shownRef}
      />
    );
  }
  return (
    <Reply
      text={entry.text}
      parts={entry.parts}
      thinking={entry.thinking ?? []}
      note={endNote(entry.stopReason, entry.elapsedMs)}
      stopped={entry.stopReason === 'cancelled'}
      changes={entry.changes}
      store={store}
      shownRef={shownRef}
    />
  );
});

/** The text of a reply, drawn again only when it has changed: turning Markdown into a page is the dearest part of it. */
const ReplyText = memo(function ReplyText({
  text,
  streaming,
  store,
}: {
  text: string;
  streaming: boolean;
  store: ChatStore;
}): ReactNode {
  return (
    <Markdown
      text={text}
      streaming={streaming}
      onCopy={(copied) => store.copy(copied)}
      onOpenLink={(url) => {
        store.openLink(url);
      }}
    />
  );
});

/** The most empty room kept under a reply being written: about a closed view of a step. */
const ROOM = 200;

/**
 * Keeps the text of a reply in its place when a step under it closes. The
 * room the step took stays for what comes next, and goes once the reply has
 * ended. Without it, everything above would drop down and climb up again
 * with each step.
 */
function useRoom(live: boolean): {
  readonly room: RefObject<HTMLDivElement | null>;
  readonly inside: RefObject<HTMLDivElement | null>;
} {
  const room = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const [outer, inner] = [room.current, inside.current];
    if (!live || outer === null || inner === null) {
      return undefined;
    }
    let kept = 0;
    let frame = 0;
    const sizes = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      // In the next frame: a size changed while sizes are told would be told
      // late, and the end of the conversation would show out of place.
      frame = requestAnimationFrame(() => {
        const now = inner.offsetHeight;
        kept = Math.min(Math.max(kept, now), now + ROOM);
        outer.style.minHeight = `${String(kept)}px`;
      });
    });
    sizes.observe(inner);
    return () => {
      sizes.disconnect();
      cancelAnimationFrame(frame);
      outer.style.minHeight = '0px';
    };
  }, [live]);
  return { room, inside };
}

/**
 * One reply: its text, with a quiet row for each stretch of work between
 * its pieces, then how it ended. `startedAt` is set while the reply is
 * being written; then the stretch at work shows its steps as they happen.
 */
export function Reply({
  text,
  parts,
  thinking,
  startedAt,
  note,
  stopped = false,
  changes,
  store,
  shownRef,
}: {
  /** What the reply changed in the files, once it has ended. */
  changes?: ChangesNote | undefined;
  text: string;
  /** The reply in order, when it is known so. Without a tool request in it, the text is drawn. */
  parts?: readonly ReplyPart[] | undefined;
  /** A block without a time has not ended yet. */
  thinking: readonly ThinkingBlock[];
  startedAt?: number | undefined;
  note?: string | undefined;
  /** The person stopped the reply. */
  stopped?: boolean;
  store: ChatStore;
  shownRef: (element: HTMLElement | null) => void;
}): ReactNode {
  const live = startedAt !== undefined;
  const { room, inside } = useRoom(live);
  // What was there when this was first drawn, as in a chat that is shown
  // again while it works: nobody knows here how long that went on already.
  const [arrivedWith] = useState(parts);
  const ordered: readonly ReplyPart[] =
    parts !== undefined && usedTools(parts) ? parts : text === '' ? [] : [{ kind: 'text', text }];
  const blocks = stretchesOf(ordered, thinking);
  // A stretch is at work while something in it goes on, or, when it ends the
  // reply, while the model has not written after its requests.
  const atWork = blocks.map(
    (block, index) =>
      live &&
      block.kind === 'stretch' &&
      (block.items.some(stillGoing) ||
        (index === blocks.length - 1 && block.items.some((item) => item.kind === 'tool'))),
  );
  const failedAtEnd = live ? new Set<number>() : failuresThatMatter(blocks, stopped);
  let before = 'start';
  return (
    <div ref={room} className={live ? undefined : 'reply-room'}>
      <div ref={inside} className="group flex flex-col gap-1">
        {/* Always drawn, so a reply with no text is reported as displaying nothing. */}
        <div ref={shownRef} className="flex flex-col gap-2">
          {blocks.map((block, index) => {
            const last = index === blocks.length - 1;
            if (block.kind === 'text') {
              // Named by the stretch before it, so it keeps its place as the reply grows.
              return (
                <ReplyText
                  key={`text after ${before}`}
                  text={block.text}
                  streaming={live && last}
                  store={store}
                />
              );
            }
            before = block.key;
            return (
              <Stretch
                key={block.key}
                items={block.items}
                atWork={atWork[index] === true}
                arrivedWith={arrivedWith}
                stopped={stopped}
                failedAtEnd={failedAtEnd}
                onDecide={(call, answer) => {
                  store.decide(call, answer);
                }}
              />
            );
          })}
        </div>
        {/* Before anything has arrived, and after thinking until the model writes. */}
        {live && !atWork.includes(true) && blocks.at(-1)?.kind !== 'text' && (
          <NowLine words="Thinking" startedAt={blocks.length === 0 ? startedAt : undefined} />
        )}
        {/* After text, once it has stopped coming for a moment while the reply goes on. */}
        {live && !atWork.includes(true) && blocks.at(-1)?.kind === 'text' && (
          <WorkingAfterPause
            length={(() => {
              const end = blocks.at(-1);
              return end?.kind === 'text' ? end.text.length : 0;
            })()}
          />
        )}
        {changes !== undefined && (
          <ChangesLine
            changes={changes}
            store={store}
            onReview={() => {
              store.review(changes.key);
            }}
            onDiscard={() => {
              store.discard(changes.key);
            }}
            onConfirm={(uncertain) => {
              store.confirmDiscard(changes.key, uncertain);
            }}
            onCancel={() => {
              store.cancelDiscard(changes.key);
            }}
          />
        )}
        {note !== undefined && <EndNote text={note} />}
        {!live && text !== '' && <ReplyActions text={text} store={store} />}
      </div>
    </div>
  );
}

/**
 * The requests whose failure the person should see at the end of a reply:
 * one that no later request made good. In the reply's last stretch only the
 * same request again does that, as a test that passed in the end; before it,
 * any later one of the same tool. A request the person stopped is not one.
 */
function failuresThatMatter(blocks: readonly ReplyBlock[], stopped: boolean): Set<number> {
  const stretches = blocks.filter((block) => block.kind === 'stretch');
  const last = stretches.at(-1);
  const steps = stretches.flatMap((stretch) =>
    stretch.items.flatMap((item) => (item.kind === 'tool' ? [{ item, stretch }] : [])),
  );
  const matter = new Set<number>();
  steps.forEach(({ item, stretch }, at) => {
    const failed = item.state === 'failed' || (item.state === 'interrupted' && !stopped);
    if (!failed) {
      return;
    }
    const madeGood = steps
      .slice(at + 1)
      .some(
        (later) =>
          later.item.name === item.name &&
          later.item.state === 'succeeded' &&
          (stretch !== last || (item.target !== undefined && later.item.target === item.target)),
      );
    if (!madeGood) {
      matter.add(item.call);
    }
  });
  return matter;
}

/** A request still running or waiting, or thinking not yet ended. */
function stillGoing(item: StretchItem): boolean {
  return item.kind === 'tool' ? item.state === undefined : item.elapsedMs === undefined;
}

/** What the status line says while a request waits for the person, if one does. */
function questionWords(parts: readonly ReplyPart[]): string | undefined {
  const items: StretchItem[] = parts.filter((part) => part.kind === 'tool');
  const call = askedCommand(parts);
  const asked = items.find((item) => item.kind === 'tool' && item.call === call);
  if (asked?.kind === 'tool' && asked.command !== undefined) {
    // The question as it stands in the chat, with the command it is about.
    const { question = 'Waiting for your answer:', command, background } = asked.command;
    const words = [question, command].map((line) =>
      linePieces(line)
        .map((piece) => piece.text)
        .join(''),
    );
    return [...words, ...(background === true ? [BACKGROUND_HINT] : [])].join(' ');
  }
  return wantsWords(items);
}

/** What the person should know of a command that does not end with the reply. */
const BACKGROUND_HINT =
  'It keeps running after this reply, until it is stopped or this chat is closed.';

/**
 * One stretch of work. While it goes on, each step has a line of its own as
 * it happens, and the one at work is open: the file shows as it is written,
 * and what a command writes as it comes. Steps further back fold into one
 * sentence above them. Once the stretch is over, all of it is that one
 * sentence, which opens onto its steps.
 *
 * A question is always shown, whatever is folded, and once a change is
 * answered the focus goes to the stretch. A command is asked about in words,
 * one at a time. Its question begins a stretch, with the message the person
 * answered with under it, and then what the command did.
 */
function Stretch({
  items,
  atWork,
  arrivedWith,
  stopped,
  failedAtEnd,
  onDecide,
}: {
  items: readonly StretchItem[];
  /** Something in it goes on, or the model has not written after it yet. */
  atWork: boolean;
  /** The parts of the reply when it was first drawn: how long those go on is not known. */
  arrivedWith?: readonly ReplyPart[] | undefined;
  stopped: boolean;
  /** Requests whose failure opens them, and this stretch, once the reply has ended. */
  failedAtEnd: ReadonlySet<number>;
  onDecide: (call: number, answer: ChangeAnswer) => void;
}): ReactNode {
  const opensAtEnd = items.some((item) => item.kind === 'tool' && failedAtEnd.has(item.call));
  // The steps the person opened or closed; the others follow `failedAtEnd`.
  const [chosen, setChosen] = useState<ReadonlyMap<number, boolean>>(new Map());
  const stepOpen = (call: number): boolean => chosen.get(call) ?? failedAtEnd.has(call);
  const whole = useRef<HTMLDivElement>(null);
  const list = useId();
  const questions = atWork ? items.filter(waitsForAnswer) : [];
  // One command is asked about at a time, the oldest that waits, and its
  // question stays with the answer once the person gave one.
  const question = items
    .filter((item) => item.kind === 'tool')
    .find((item) => (atWork && isAsked(item)) || item.command?.said !== undefined)?.command;
  const { earlier, recent } = atWork ? atWorkParts(items) : { earlier: items, recent: [] };
  // Once the person has opened or closed it, it stays as they left it.
  const [picked, setPicked] = useState<boolean>();
  const open = picked ?? opensAtEnd;
  const opens = earlier.some(
    (item) => item.kind === 'tool' || (item.elapsedMs !== undefined && item.summary.trim() !== ''),
  );
  const words = stretchWords(earlier, { stopped });
  // What the model does when no step goes on: it thinks, and about what.
  const active = items.find((item) => item.kind === 'thinking' && item.elapsedMs === undefined);
  const going = recent.some((step) => step.state === undefined && step.draft !== 'written');
  const seen = seenStep(recent);
  const known = (call: number): boolean =>
    arrivedWith?.some((part) => part.kind === 'tool' && part.call === call) === true;
  const last = items.findLast((item) => item.kind === 'tool');
  const step = (item: Extract<StretchItem, { kind: 'tool' }>): ReactNode => (
    <ToolStepLine
      note={item}
      live={atWork}
      seen={item === seen}
      clock={!known(item.call)}
      open={stepOpen(item.call)}
      onToggle={() => {
        setChosen(new Map(chosen).set(item.call, !stepOpen(item.call)));
      }}
      onDecide={() => undefined}
    />
  );
  return (
    <div ref={whole} tabIndex={-1} className="stretch flex flex-col gap-1">
      {/* It begins the stretch, so the answer comes before what it led to. */}
      {question !== undefined && (
        <>
          <CommandQuestion note={question} />
          {question.said !== undefined && <UserMessage text={question.said} />}
        </>
      )}
      {earlier.length > 0 &&
        (opens ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={list}
            className="work thought-toggle work-toggle max-w-full self-start rounded text-left"
            onClick={() => {
              setPicked(!open);
            }}
          >
            {words}
            <Icon name={open ? 'chevron-down' : 'chevron-right'} className="work-chevron" />
          </button>
        ) : (
          <p className="work">{words}</p>
        ))}
      {/* Always in the page with its row, so the row names a list that exists. */}
      {earlier.length > 0 && (
        <div id={list} className="work work-list flex flex-col gap-1 empty:hidden">
          {open && !earlier.some((item) => item.kind === 'tool') && (
            // Thinking alone opens onto its summaries, one after another, in plain text.
            <p className="thought-summary whitespace-pre-wrap">
              {earlier
                .map((item) => (item.kind === 'thinking' ? item.summary.trim() : ''))
                .filter((summary) => summary !== '')
                .join('\n\n')}
            </p>
          )}
          {open &&
            earlier.some((item) => item.kind === 'tool') &&
            earlier.map((item) =>
              item.kind === 'thinking' ? (
                item.elapsedMs !== undefined && (
                  <Thought
                    key={`thought ${String(item.index)}`}
                    note={{ summary: item.summary, elapsedMs: item.elapsedMs }}
                  />
                )
              ) : (
                <Fragment key={`call ${String(item.call)}`}>{step(item)}</Fragment>
              ),
            )}
        </div>
      )}
      {recent.map((item) => (
        <Fragment key={`call ${String(item.call)}`}>{step(item)}</Fragment>
      ))}
      {atWork && !going && questions.length === 0 && (
        <NowLine
          key={active?.kind === 'thinking' ? `thought ${String(active.index)}` : 'between'}
          words={active?.kind === 'thinking' ? workingLabel(active.summary) : betweenWords(items)}
          clock={last?.kind !== 'tool' || !known(last.call)}
        />
      )}
      {questions.map(
        (item) =>
          item.kind === 'tool' &&
          item.change?.waiting === true && (
            <ToolStepLine
              key={`asks ${String(item.call)}`}
              note={item}
              live
              onDecide={(answer) => {
                onDecide(item.call, answer);
                // The question goes with its buttons: the focus stays on this stretch.
                whole.current?.focus();
              }}
            />
          ),
      )}
    </div>
  );
}

/**
 * One tool request of a reply: a line with what was done and how it went.
 * While it is the one at work, the work itself shows under it. A change or a
 * command opens from the line itself onto the diff, or the command and what
 * it wrote. While the person is asked about it, it is open with its answers.
 * Its stretch keeps whether it is open, so folding the stretch forgets
 * nothing.
 */
function ToolStepLine({
  note,
  live,
  seen = false,
  clock = true,
  open = false,
  onToggle,
  onDecide,
}: {
  note: ToolNote;
  live: boolean;
  /** The step whose work is seen under its line. */
  seen?: boolean;
  /** Whether it is known when it began. */
  clock?: boolean;
  open?: boolean;
  onToggle?: () => void;
  onDecide: (answer: ChangeAnswer) => void;
}): ReactNode {
  const line = toolLine(note, live);
  const asking =
    live &&
    note.state === undefined &&
    (note.command?.waiting === true || note.change?.waiting === true);
  const opens =
    !asking &&
    (note.command !== undefined ||
      (note.output !== undefined && note.state !== undefined) ||
      note.change !== undefined);
  const body = useId();
  // Opened by the person, the step shows all there is: not its end once more.
  const peek = seen && !open ? peekOf(note) : undefined;
  const words = (
    <>
      <span className={line.running ? 'shimmer' : undefined}>{line.label}</span>
      {line.detail !== undefined && `, ${line.detail}`}
      {line.running && clock && (
        // How long an answer was read is not how long the command runs.
        <Clock key={note.command?.reading === true ? 'reading' : 'work'} />
      )}
    </>
  );
  const quiet = `tool-step work break-words ${line.running ? 'work-now' : ''}`;
  const shown = asking || open;
  return (
    <div className="flex flex-col gap-1">
      {opens ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={body}
          className={`${quiet} thought-toggle work-toggle max-w-full self-start rounded text-left`}
          onClick={onToggle}
        >
          {words}
          <Icon name={open ? 'chevron-down' : 'chevron-right'} className="work-chevron" />
        </button>
      ) : (
        <p className={quiet}>{words}</p>
      )}
      {(opens || asking) && (
        // Always in the page, so the line names a part that exists.
        <div id={body} className="flex flex-col gap-1 empty:hidden">
          {shown && note.command !== undefined && <Command note={note.command} />}
          {shown && note.change !== undefined && (
            <Change note={note.change} asking={asking} onDecide={onDecide} />
          )}
          {/* Before its end, output is only the last of it: never shown as all it wrote. */}
          {open && note.state !== undefined && note.output !== undefined && (
            <Output text={note.output} />
          )}
        </div>
      )}
      {peek !== undefined && (
        // The change of an edit takes the place of the text being written for it.
        <PeekView
          key={note.tail === undefined && note.name === 'edit_file' ? 'change' : 'lines'}
          peek={peek}
        />
      )}
    </div>
  );
}

/**
 * What a reply changed in the files, in one line, with the way to discard
 * it: every file is put back as it was before the message. The person is
 * shown the files first, and nothing is put back before they say so.
 */
function ChangesLine({
  changes,
  store,
  onReview,
  onDiscard,
  onConfirm,
  onCancel,
}: {
  changes: ChangesNote;
  store: ChatStore;
  onReview: () => void;
  onDiscard: () => void;
  onConfirm: (uncertain: boolean) => void;
  onCancel: () => void;
}): ReactNode {
  // While a reply is written, the changes of earlier replies are not reviewed.
  const busy = useSyncExternalStore(store.subscribe, () => store.getState().pending !== null);
  const count = changes.files === 1 ? '1 file' : `${String(changes.files)} files`;
  const words =
    changes.state === 'discarded'
      ? `${count} changed, discarded`
      : changes.state === 'partly'
        ? `${count} changed, not all could be put back`
        : `${count} changed`;
  return (
    <div className="flex flex-col gap-0.5 text-[12px] text-[var(--vscode-descriptionForeground)]">
      <div className="flex items-center gap-1.5">
        <Icon name="diff" className="text-[12px]" />
        <span>{words}</span>
        {changes.state !== 'discarded' &&
          changes.final !== true &&
          changes.asking === undefined &&
          !busy && (
            // An icon with the word: an icon alone does not say this.
            <button
              type="button"
              title="Review: each file before this message beside what it is now"
              onClick={onReview}
              className="text-button flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-[var(--vscode-toolbar-hoverBackground)]"
            >
              <Icon name="diff-multiple" className="text-[12px]" />
              Review
            </button>
          )}
        {changes.state !== 'discarded' &&
          changes.final !== true &&
          changes.asking === undefined && (
            <IconButton
              label="Discard these changes: put the files back as they were before this message"
              icon="discard"
              onClick={onDiscard}
            />
          )}
      </div>
      {changes.note !== undefined && <p className="whitespace-pre-wrap">{changes.note}</p>}
      {changes.asking !== undefined && (
        // A new question begins with the box unticked: a tick never carries over.
        <DiscardAsk
          key={[String(changes.key), ...changes.asking.sure, '', ...changes.asking.unsure].join(
            '\n',
          )}
          asking={changes.asking}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      )}
    </div>
  );
}

/** Paths of files, one to a line, and how many more there are than are named. */
function Paths({ paths, count }: { paths: readonly string[]; count: number }): ReactNode {
  return (
    <ul className="max-h-40 overflow-y-auto pl-4" dir="ltr">
      {paths.map((path, at) => (
        <li key={at}>{path}</li>
      ))}
      {count > paths.length && <li>and {String(count - paths.length)} more</li>}
    </ul>
  );
}

/**
 * The files that would be put back, before any is. Files that changed
 * while a command ran are put back only when the person ticks them: the
 * engine cannot tell their own work in such a file from the command's.
 */
function DiscardAsk({
  asking,
  onConfirm,
  onCancel,
}: {
  asking: DiscardQuestion;
  onConfirm: (uncertain: boolean) => void;
  onCancel: () => void;
}): ReactNode {
  const [uncertain, setUncertain] = useState(false);
  // The box is offered only when every file it stands for is named under it.
  const named = asking.unsure.length === asking.unsureCount;
  const files = (count: number): string => (count === 1 ? '1 file' : `${String(count)} files`);
  return (
    <div
      className="flex flex-col gap-1"
      role="group"
      aria-label="Put the files back as they were before this message?"
    >
      {asking.sureCount > 0 && (
        <>
          <span>Will be put back: {files(asking.sureCount)}</span>
          <Paths paths={asking.sure} count={asking.sureCount} />
        </>
      )}
      {asking.unsureCount > 0 && !named && (
        <span>
          {files(asking.unsureCount)} changed while a command ran. That is too many to name here, so
          they are left as they are.
        </span>
      )}
      {asking.unsureCount > 0 && named && (
        <>
          <label className="flex items-start gap-1.5">
            <input
              type="checkbox"
              checked={uncertain}
              onChange={(event) => {
                setUncertain(event.target.checked);
              }}
            />
            <span>
              Also put back {files(asking.unsureCount)} that changed while a command ran. If you
              saved one of them yourself in that time, your work in it is undone too.
            </span>
          </label>
          <Paths paths={asking.unsure} count={asking.unsureCount} />
        </>
      )}
      <div className="flex items-center gap-1">
        {(asking.sureCount > 0 || uncertain) && (
          <IconButton
            label="Put these files back"
            icon="check"
            onClick={() => {
              onConfirm(uncertain);
            }}
          />
        )}
        <IconButton label="Leave the files as they are" icon="close" onClick={onCancel} />
      </div>
    </div>
  );
}

/** What a command wrote. Plain text, never drawn as anything else. */
function Output({ text }: { text: string }): ReactNode {
  return (
    <div className="diff text-[12px]" role="group" aria-label="Output of the command">
      <pre className="command-text" dir="ltr" tabIndex={0}>
        {plainOutput(text)}
      </pre>
    </div>
  );
}

/**
 * The command a tool request would run, whole, with every character that
 * would not be seen named by its number. Its step's line opens and closes it.
 */
function Command({ note }: { note: CommandNote }): ReactNode {
  return (
    <div className="change flex flex-col gap-1 text-[12px]">
      <div className="diff" role="group" aria-label="Command">
        <div className="command-text" dir="ltr" tabIndex={0}>
          <Pieces pieces={linePieces(note.command)} />
        </div>
      </div>
    </div>
  );
}

/**
 * The person is asked whether a command may run: the model's sentence, and
 * the whole command in a box under it. The person answers with a message, in
 * any words. The sentence is plain text on one line, and the box is drawn by
 * the page from the command that would run. Its icon is one that no text of
 * the model can draw, so a block of code in a reply never passes for it.
 * The page adds no words of its own: without a sentence, the box stands alone.
 */
function CommandQuestion({ note }: { note: CommandNote }): ReactNode {
  return (
    <div className="command-question flex flex-col gap-1.5">
      {note.question !== undefined && (
        <p className="command-words" dir="auto">
          <Pieces pieces={linePieces(note.question)} />
        </p>
      )}
      <div className="diff flex items-baseline">
        <Icon
          name="terminal"
          className="flex-none translate-y-[2px] pl-2 text-[12px] text-[var(--vscode-descriptionForeground)]"
        />
        <div
          className="command-text min-w-0 flex-1"
          dir="ltr"
          tabIndex={0}
          role="group"
          aria-label="Command"
        >
          <Pieces pieces={linePieces(note.command)} />
        </div>
      </div>
      {note.waiting && note.background === true && (
        <p className="text-[12px] text-[var(--vscode-descriptionForeground)]">{BACKGROUND_HINT}</p>
      )}
    </div>
  );
}

/** Why a change is shown to the person whatever they chose. */
function mustWords(note: ChangeNote): string | undefined {
  if (!note.must) {
    return undefined;
  }
  if (note.change.guarded) {
    return 'A change to this file can make code run, so iCode asks about it every time.';
  }
  return note.change.undoable
    ? 'iCode asks about this change every time.'
    : "iCode can't undo this change, so it asks about it every time.";
}

/**
 * The change a tool request makes to a file: the lines it takes away and
 * puts in, with the lines around them. While the person is asked about it,
 * its answers are under it. Its step's line opens and closes it.
 */
function Change({
  note,
  asking,
  onDecide,
}: {
  note: ChangeNote;
  asking: boolean;
  onDecide: (answer: ChangeAnswer) => void;
}): ReactNode {
  const { change } = note;
  const must = mustWords(note);
  return (
    <div className="change flex flex-col gap-1 text-[12px]">
      <div className="diff" role="group" aria-label={`Change to ${change.path}`}>
        <div className="diff-path" dir="ltr">
          <Pieces pieces={linePieces(change.path)} />
        </div>
        <div className="diff-lines">
          {diffRows(change).map((row, index) => (
            <div key={index} className={`diff-row ${row.kind}`}>
              <span className="diff-number" aria-hidden="true">
                {row.number}
              </span>
              <span className="diff-sign">
                {row.kind === 'added' ? '+' : row.kind === 'removed' ? '-' : ' '}
              </span>
              <span className="diff-text" dir="ltr">
                <Pieces pieces={row.pieces} />
              </span>
            </div>
          ))}
        </div>
      </div>
      {asking && (
        <div className="flex flex-wrap items-center gap-1.5">
          <AnswerButton
            word="Accept"
            about="Accept this change"
            icon="check"
            primary
            onClick={() => {
              onDecide('accept');
            }}
          />
          {/* The rest of a turn is never accepted with a change that is asked about every time. */}
          {!note.must && (
            <AnswerButton
              word="Accept all"
              about="Accept this change, and make the rest of this reply's changes without asking. iCode still asks about some, such as a change it cannot undo."
              icon="check-all"
              onClick={() => {
                onDecide('rest');
              }}
            />
          )}
          <AnswerButton
            word="Reject"
            about="Do not make this change"
            icon="close"
            onClick={() => {
              onDecide('refuse');
            }}
          />
          {must !== undefined && (
            <div className="basis-full text-[var(--vscode-descriptionForeground)]">{must}</div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * An answer to a question: an icon and a short word, which is also its name
 * for a screen reader. The longer meaning shows on hover and is read as its
 * description.
 */
function AnswerButton({
  word,
  about,
  icon,
  primary = false,
  onClick,
}: {
  word: string;
  about?: string;
  icon: string;
  primary?: boolean;
  onClick: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      title={about ?? word}
      onClick={onClick}
      className={`answer-button flex h-6 shrink-0 items-center gap-1 rounded-md px-2 whitespace-nowrap ${primary ? 'primary' : ''}`}
    >
      <Icon name={icon} />
      {word}
    </button>
  );
}

function UserMessage({ text }: { text: string }): ReactNode {
  return (
    <div className="max-w-[85%] self-end rounded-xl border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)] px-3 py-1.5 break-words whitespace-pre-wrap text-[var(--vscode-input-foreground)]">
      {text}
    </div>
  );
}

function workingLabel(thinking: string | undefined): string {
  if (thinking === undefined) {
    return 'Thinking';
  }
  const about = headline(thinking);
  return about === undefined ? 'Thinking' : `Thinking: ${about}`;
}

/**
 * The thinking of a reply that has ended so far, folded: one quiet line with
 * its time. With a summary it opens and closes on a click or a key. Without
 * one it is plain text, so there is never a line that opens onto nothing.
 */
function Thought({ note }: { note: ThinkingNote }): ReactNode {
  const [open, setOpen] = useState(false);
  const label = thoughtNote(note.elapsedMs);
  const summary = note.summary.trim();
  if (summary === '') {
    return <p className="work">{label}</p>;
  }
  return (
    <div className="work flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        className="thought-toggle work-toggle flex items-center gap-1 self-start rounded"
        onClick={() => {
          setOpen(!open);
        }}
      >
        {label}
        <Icon name={open ? 'chevron-down' : 'chevron-right'} className="work-chevron" />
      </button>
      {open && (
        // Plain text: a summary is never drawn as Markdown or mistaken for the answer.
        <p className="thought-summary whitespace-pre-wrap">{summary}</p>
      )}
    </div>
  );
}

/** The quiet line that says how a request ended and how long it took. */
function EndNote({ text }: { text: string }): ReactNode {
  return <p className="text-[12px] text-[var(--vscode-descriptionForeground)]">{text}</p>;
}

/** How long text may stand still before the reply shows again that it goes on. */
export const TEXT_PAUSE_MS = 1500;

/**
 * The working line under text that has stopped growing while the reply goes
 * on: while text arrives, the text itself shows the work.
 */
function WorkingAfterPause({ length }: { length: number }): ReactNode {
  const [still, setStill] = useState(false);
  useEffect(() => {
    setStill(false);
    const timer = setTimeout(() => {
      setStill(true);
    }, TEXT_PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [length]);
  return still ? <NowLine words="Thinking" /> : null;
}

/** Shown on hover under a finished reply. */
function ReplyActions({ text, store }: { text: string; store: ChatStore }): ReactNode {
  return (
    <div className="flex gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
      <CopyButton label="Copy reply" onCopy={() => store.copy(text)} />
    </div>
  );
}

function IconButton({
  label,
  icon,
  onClick,
  disabled,
}: {
  label: string;
  icon: string;
  onClick: () => void;
  disabled?: boolean;
}): ReactNode {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled === true}
      onClick={onClick}
      className="icon-button flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--vscode-icon-foreground)] disabled:cursor-default disabled:opacity-40"
    >
      <Icon name={icon} />
    </button>
  );
}

/** The two ways changes are made, as the person reads them. */
const MODES: Readonly<Record<ChangeMode, { name: string; icon: string; says: string }>> = {
  auto: {
    name: 'Auto',
    icon: 'zap',
    says: 'Changes to files are made at once. iCode still asks about a change it cannot undo, or one that can make code run.',
  },
  ask: { name: 'Ask', icon: 'eye', says: 'iCode asks about each change to a file first.' },
};

/**
 * A small sheet that opens just above the message box. It closes when the
 * person presses Escape, presses anywhere else in the page, or moves the
 * cursor out of it. After Escape the cursor goes back to what opened it.
 * It stays open while the person is in another window.
 */
function Sheet({
  opener,
  onClose,
  children,
}: {
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const sheet = useRef<HTMLDivElement>(null);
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
      className="sheet absolute right-3 bottom-full left-3 z-10 mb-0.5 flex max-h-[min(60vh,360px)] flex-col overflow-y-auto rounded-lg border border-[var(--vscode-editorWidget-border,var(--vscode-widget-border,transparent))] bg-[var(--vscode-editorWidget-background,var(--vscode-input-background))] text-[var(--vscode-editorWidget-foreground,var(--vscode-foreground))]"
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

/** The words for each effort, by the choices the model has. */
const EFFORT_WORDS: Readonly<
  Record<
    'medium-high' | 'default-high',
    Record<Effort, { name: string; icon: string; says: string }>
  >
> = {
  'medium-high': {
    medium: {
      name: 'Medium',
      icon: 'dashboard',
      says: 'Thinks as much as most tasks need.',
    },
    high: {
      name: 'High',
      icon: 'flame',
      says: 'Thinks more before it answers. Slower, and it can cost more.',
    },
  },
  'default-high': {
    medium: {
      name: 'Default',
      icon: 'dashboard',
      says: "The model's own setting.",
    },
    high: {
      name: 'High',
      icon: 'flame',
      says: 'Thinks more before it answers. Slower, and it can cost more.',
    },
  },
};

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
 * The saved keys of the person. A click on one makes it the key in use in
 * this window. The page is told a name and a host of each, and never any
 * part of a key.
 */
function KeyList({ keys, store }: { keys: KeysNote; store: ChatStore }): ReactNode {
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
      {keys.items.length === 0 &&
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

/**
 * The models of the provider with a line to search them. A name that is
 * typed and is not the id of a listed model can be used as it is: a server
 * need not list what it runs. The cursor stays in the search line, and the
 * arrow keys move the highlight.
 */
function ModelList({
  models,
  onPick,
}: {
  models: ModelsNote;
  onPick: (id: string, key?: string) => void;
}): ReactNode {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  // The highlight follows a model, by its id: a list that comes again must not move it to another.
  const [moved, setMoved] = useState<string | null>(null);
  useEffect(() => {
    search.current?.focus();
  }, []);
  const items = models.state === 'ready' ? models.items : [];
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
  // With the models of several saved keys, each key keeps its own together.
  const groups = models.state === 'ready' && models.groups !== undefined ? models.groups : [];
  const places = new Map(groups.map((group, place) => [group.id, place]));
  const groupOf = (line: ModelLine): number => places.get(line.key ?? '') ?? -1;
  // A name that is typed goes to the key in use. Without one, none is offered.
  const typedFor = groups.find((group) => group.inUse === true);
  const found = matchingModels(items, query)
    .filter((line) => wide || line.shelf === undefined || line.inUse === true)
    .map((line, place) => ({ line, place }))
    .sort(
      (one, other) =>
        groupOf(one.line) - groupOf(other.line) ||
        rank(one.line) - rank(other.line) ||
        one.place - other.place,
    )
    .map(({ line }) => line);
  // A model is told apart by its id and the key it is of.
  const rows: readonly { id: string; mark: string; line?: ModelLine }[] = [
    ...found.map((line) => ({ id: line.id, mark: `${line.key ?? ''} ${line.id}`, line })),
    // Only when nothing listed matches, and what is typed can be an id.
    ...(typed !== '' &&
    found.length === 0 &&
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
          className="px-3 pt-1.5 pb-0.5 text-[0.85em] text-[var(--vscode-descriptionForeground)]"
        >
          {group.label}
          {group.words !== undefined && `: ${group.words}`}
        </li>
      ));
  // Until the person moves it, the highlight is on the model in use, or on the first line.
  const start = Math.max(
    0,
    rows.findIndex((row) => row.line?.inUse === true),
  );
  const kept = moved === null ? -1 : rows.findIndex((row) => row.mark === moved);
  const highlighted = Math.min(kept === -1 ? start : kept, rows.length - 1);
  const active = rows[highlighted];
  useEffect(() => {
    document
      .getElementById(`model-row-${String(highlighted)}`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlighted, rows.length]);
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
            }
          } else if (event.key === 'Enter') {
            // Never a message sent by the form around the sheet.
            event.preventDefault();
            // A key still held down from sending a message chooses nothing.
            if (active !== undefined && !event.repeat) {
              onPick(active.id, active.line?.key);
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
            : items.length === 0
              ? 'The provider listed no models. You can type a model name.'
              : models.more === true
                ? 'The provider has more models than are listed. You can type a name.'
                : rows.length === 0
                  ? 'No model matches.'
                  : ''}
      </p>
      <ul
        id="model-rows"
        role="listbox"
        aria-label="Models"
        className="min-h-0 overflow-y-auto pb-1"
      >
        {rows.map((row, index) => (
          <Fragment key={row.mark}>
            {heads(index)}
            <li
              id={`model-row-${String(index)}`}
              role="option"
              aria-selected={index === highlighted}
              className="history-item flex cursor-pointer items-baseline gap-2 px-3 py-1"
              onClick={() => {
                onPick(row.id, row.line?.key);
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
                  <span className="history-description min-w-0 flex-1 truncate text-[0.9em] text-[var(--vscode-descriptionForeground)]">
                    {[
                      // Why a model is apart comes first: a long id is cut at its end.
                      ...(row.line.shelf === 'other' ? ['not for chat'] : []),
                      ...(row.line.retires !== undefined
                        ? [`retires ${row.line.retires}`]
                        : row.line.shelf === 'older'
                          ? ['older']
                          : []),
                      ...(row.line.name === undefined ? [] : [row.line.id]),
                      ...(row.line.standard === true ? ['default'] : []),
                    ].join(', ')}
                  </span>
                </>
              )}
            </li>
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

function Composer({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const input = useRef<HTMLTextAreaElement>(null);
  const working = state.pending !== null;
  // While the reply asks about a command, a message is the answer to it.
  const asking = state.pending !== null && askedCommand(state.pending.parts) !== undefined;
  const canSend = (!working || asking) && state.chatKey !== null && state.draft.trim() !== '';
  // The text area grows with its text, up to a limit, then scrolls.
  useLayoutEffect(() => {
    const element = input.current;
    if (element !== null) {
      element.style.height = 'auto';
      element.style.height = `${String(Math.min(element.scrollHeight, 200))}px`;
    }
  }, [state.draft]);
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
    if (composerTakesFocus(document.activeElement, document.body, input.current)) {
      input.current?.focus();
    }
  }, [state.replyEnded]);
  const placeholder = asking
    ? 'Answer iCode'
    : state.entries.length === 0
      ? 'What should iCode do?'
      : 'Reply to iCode';
  const [sheet, setSheet] = useState<'mode' | 'effort' | null>(null);
  const modeButton = useRef<HTMLButtonElement>(null);
  const effortButton = useRef<HTMLButtonElement>(null);
  // Shown only for a model that has a choice.
  const effortWords =
    state.effort === null || state.effort.choices === 'none'
      ? undefined
      : EFFORT_WORDS[state.effort.choices];
  // The menu goes with its button, and does not come back by itself with it.
  const effortShown = effortWords !== undefined;
  useEffect(() => {
    if (!effortShown) {
      setSheet((open) => (open === 'effort' ? null : open));
    }
  }, [effortShown]);
  const modelButton = useRef<HTMLButtonElement>(null);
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
        // Sent with the pointer on the Send button, which now goes away. The
        // cursor returns to the text, so the person can keep typing.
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
      {sheet === 'effort' && state.effort !== null && effortWords !== undefined && (
        <Sheet
          opener={effortButton}
          onClose={() => {
            setSheet(null);
          }}
        >
          <ChoiceMenu
            label="How much the model thinks"
            options={EFFORTS}
            chosen={state.effort.effort}
            words={effortWords}
            onPick={(effort) => {
              if (effort !== state.effort?.effort) {
                store.setEffort(effort);
              }
              setSheet(null);
              effortButton.current?.focus();
            }}
          />
        </Sheet>
      )}
      {state.keysOpen && state.keys !== null && (
        <Sheet
          opener={noOpener}
          onClose={() => {
            store.closeKeys();
          }}
        >
          {state.keyForm ? (
            <KeyForm
              taken={state.keys.items.map((item) => item.place)}
              onSave={(key, place, address, name) => {
                store.saveKey(key, place, address, name);
              }}
              onCancel={() => {
                store.leaveKeyForm();
              }}
            />
          ) : (
            <KeyList keys={state.keys} store={store} />
          )}
        </Sheet>
      )}
      {state.models !== null && (
        <Sheet
          opener={modelButton}
          onClose={() => {
            store.closeModels();
          }}
        >
          <ModelList
            models={state.models}
            onPick={(id, key) => {
              store.pickModel(id, key);
              // Back to the button that opened the list. A first choice lets
              // a message be sent, so the cursor goes to the message.
              (state.access?.modelNeeded === true ? input : modelButton).current?.focus();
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
          {state.effort !== null && effortWords !== undefined && (
            <button
              ref={effortButton}
              type="button"
              aria-haspopup="menu"
              aria-expanded={sheet === 'effort'}
              title={`${effortWords[state.effort.effort].name} effort: how much the model thinks. Click to choose.`}
              aria-label={`Effort: ${effortWords[state.effort.effort].name}. Choose another.`}
              onClick={() => {
                store.closeModels();
                store.closeKeys();
                setSheet(sheet === 'effort' ? null : 'effort');
              }}
              className="text-button composer-choice flex shrink-0 items-center gap-1"
            >
              <Icon name={effortWords[state.effort.effort].icon} />
              <span className="choice-word">{effortWords[state.effort.effort].name}</span>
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
                  : `Model: ${state.access.model}. Click to choose another.`
              }
              aria-label={
                state.access.modelNeeded === true
                  ? state.access.model
                  : `Model: ${state.access.model}. Choose another.`
              }
              onClick={() => {
                if (state.models === null) {
                  setSheet(null);
                  store.closeKeys();
                  store.openModels();
                } else {
                  store.closeModels();
                }
              }}
              className="text-button composer-choice min-w-0 truncate"
            >
              {state.access.model}
            </button>
          )}
          {/* Keyed by the chat, so open details never carry over to another chat. */}
          <ContextMeter key={state.chatKey ?? -1} context={state.context} />
          {working && (
            // The two buttons are separate elements. Otherwise the Stop button
            // that has the focus would become the Send button and keep it,
            // and the next key press would send what is typed.
            <button
              key="stop"
              type="button"
              aria-label="Stop"
              title="Stop"
              onClick={() => {
                store.stop();
                // The button goes away, so the cursor returns to the text.
                input.current?.focus();
              }}
              className="send-button stop-button flex h-[26px] shrink-0 w-[26px] items-center justify-center rounded-[7px]"
            >
              <Icon name="primitive-square" />
            </button>
          )}
          {/* While the reply asks about a command, the answer is sent beside Stop. */}
          {(!working || asking) && (
            <button
              key="send"
              type="submit"
              aria-label="Send"
              title="Send"
              disabled={!canSend}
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
              className="history-item group flex cursor-pointer items-center gap-1 px-4 py-1.5"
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
                    <span className="history-description text-[0.9em] text-[var(--vscode-descriptionForeground)]">
                      {item.description}
                      {item.state === undefined
                        ? null
                        : item.state === 'waiting'
                          ? ', waiting for you'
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
