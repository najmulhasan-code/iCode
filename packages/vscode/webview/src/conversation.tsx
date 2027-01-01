import {
  Fragment,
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
} from 'react';
import { OWN_NUMBERS, type ReplyPart, type SentNote, usedTools } from '../../src/panelProtocol';
import { type BoxActions, Files, Pieces, Reads, StepBox } from './boxes';
import { ChangedFiles } from './changes';
import { CopyButton } from './copy';
import { linePieces } from './diffLines';
import { Markdown } from './markdown';
import {
  type BackgroundFacts,
  type LineColor,
  type ReplyRow,
  STAYS,
  backgroundFacts,
  lineOf,
  partsOf,
  rowsOf,
} from './replyRows';
import { type Status, endingOf, statusOf } from './status';
import type { ChatState, ChatStore, Pending } from './store';
import { type Shown, daysOf, newestOf, tasksOf } from './tasks';
import { CLOCK_AFTER_MS, cutShort, formatElapsed } from './timing';

export function Thread({ store, state }: { store: ChatStore; state: ChatState }): ReactNode {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const { hold, settle, ...follow } = useFollow(
    scroller,
    content,
    // Not for a reply that begins by itself: the person may be reading further up.
    state.pending === null || state.pending.id >= OWN_NUMBERS ? undefined : state.pending.id,
    state.sends,
    state.chatKey,
  );
  const actions = useMemo(
    (): BoxActions => ({
      openFile: (path) => {
        store.openFile(path);
      },
      hold,
      settle,
    }),
    [store, hold, settle],
  );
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
  const [asked, at] = [pending?.text, pending?.at];
  // Kept as it is while the reply grows, so it is not drawn again each time.
  const question = useMemo(
    (): Shown | undefined =>
      asked === undefined
        ? undefined
        : { kind: 'user', text: asked, ...(at === undefined ? {} : { at }) },
    [asked, at],
  );
  // The message being answered and its reply stand where their entries will.
  const shown: readonly Shown[] =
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
  const facts = backgroundFacts(shown.map(partsOf));
  const tasks = tasksOf(shown);
  const days = daysOf(tasks, Date.now());
  const newest = newestOf(tasks);
  return (
    <div
      ref={scroller}
      className="conversation min-h-0 flex-1 overflow-y-auto"
      role="log"
      aria-label="Conversation"
      aria-busy={pending !== null}
      {...follow}
    >
      <div ref={content}>
        {tasks.map(({ first, entries }, index) => (
          // Of its chat as well: what the person opened stays with the task it is in.
          <TaskView
            key={`${String(state.chatKey)} ${String(first)}`}
            first={first}
            entries={entries}
            facts={facts.slice(first, first + entries.length)}
            day={days[index]}
            past={index < newest}
            store={store}
            actions={actions}
            register={register}
          />
        ))}
        {pending !== null && <StatusLine key={pending.id} pending={pending} />}
        {state.waiting.length > 0 && <Waiting items={state.waiting} store={store} />}
        {state.notSent !== null && <p className="waits-not">{state.notSent}</p>}
      </div>
    </div>
  );
}

/** How long what the person opened takes to be there, and a little more. */
const OPENED_MS = 700;

/** How long the page takes to glide up for a message that was sent. */
const GLIDE_MS = 260;

/** Whether the person asked for less motion, in the system or in VS Code. */
const wantsStillness = (): boolean =>
  matchMedia('(prefers-reduced-motion: reduce)').matches ||
  document.querySelector('.vscode-reduce-motion') !== null;

/**
 * Keeps the end of the conversation in sight while it grows, by whatever
 * grows in it, until the person moves up to read: from then on the page
 * stays where they put it. It follows again once they are back at the end,
 * or send a message. For a message all that is in sight glides up as one to
 * make room for it.
 */
function useFollow(
  scroller: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
  request: number | undefined,
  /** How many messages the person sent while a reply was written. */
  sends: number,
  chat: number | null,
): {
  readonly onScroll: () => void;
  readonly onWheel: (event: { readonly deltaY: number; readonly target: EventTarget }) => void;
  /** What the person opens or shuts stays where it is, and the end is not followed for it. */
  readonly hold: () => void;
  /**
   * Something above what is in sight became smaller. Where the page now
   * stands is taken as it is, never as the person moving up.
   */
  readonly settle: () => void;
} {
  const following = useRef(true);
  const before = useRef(0);
  const holding = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Measured by what is in the page and not by how far it can be moved: while
  // it glides, that is more.
  const lastTop = useCallback(
    (element: HTMLElement): number =>
      Math.max(0, (content.current?.offsetHeight ?? 0) - element.clientHeight),
    [content],
  );
  const toEnd = useCallback((): void => {
    const element = scroller.current;
    if (element !== null && following.current) {
      element.scrollTop = lastTop(element);
      before.current = element.scrollTop;
    }
  }, [scroller, lastTop]);
  const last = useRef<{ request?: number | undefined; sends: number; chat?: number | null }>({
    sends: 0,
  });
  useLayoutEffect(() => {
    const element = scroller.current;
    const was = last.current;
    last.current = { request, sends, chat };
    const isNew = request !== undefined && request !== was.request;
    if (element === null || !(isNew || sends > was.sends)) {
      return;
    }
    const from = element.scrollTop;
    following.current = true;
    toEnd();
    const by = element.scrollTop - from;
    // A chat that was only opened stands at its end from the start, and from
    // far up the page there is nothing in sight that could glide.
    if (was.chat === chat && by > 0 && by < element.clientHeight && !wantsStillness()) {
      content.current?.animate(
        [{ transform: `translateY(${String(by)}px)` }, { transform: 'none' }],
        { duration: GLIDE_MS, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
    }
  }, [request, sends, chat, toEnd, scroller, content]);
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
      clearTimeout(holding.current);
    };
  }, [scroller, content, toEnd]);
  const hold = useCallback((): void => {
    following.current = false;
    clearTimeout(holding.current);
    holding.current = setTimeout(() => {
      const element = scroller.current;
      if (element !== null && lastTop(element) - element.scrollTop < 2) {
        following.current = true;
      }
    }, OPENED_MS);
  }, [scroller, lastTop]);
  const settle = useCallback((): void => {
    toEnd();
    before.current = scroller.current?.scrollTop ?? 0;
  }, [scroller, toEnd]);
  return {
    hold,
    settle,
    onScroll: () => {
      const element = scroller.current;
      if (element === null) {
        return;
      }
      const below = lastTop(element) - element.scrollTop;
      if (below < 2 || (below < 24 && element.scrollTop > before.current)) {
        following.current = true;
      } else if (element.scrollTop < before.current) {
        following.current = false;
      }
      before.current = element.scrollTop;
    },
    // A turn of the wheel upwards counts at once, also when text that comes
    // in the same moment would bring the end back.
    onWheel: ({ deltaY, target }) => {
      const element = scroller.current;
      if (
        deltaY < 0 &&
        element !== null &&
        element.scrollTop > 0 &&
        !movesInside(target, element)
      ) {
        following.current = false;
      }
    },
  };
}

/** Whether a turn of the wheel upwards moves a box in the conversation, and not the conversation. */
function movesInside(target: EventTarget, scroller: HTMLElement): boolean {
  let at = target instanceof Element ? target : null;
  while (at !== null && at !== scroller) {
    if (at.scrollTop > 0 && getComputedStyle(at).overflowY !== 'hidden') {
      return true;
    }
    at = at.parentElement;
  }
  return false;
}

// -------------------------------------------------------------------- a task

/** The row of an entry, with its part of the line beside it. */
interface Row {
  readonly key: string;
  readonly line: LineColor;
  /** The entry it is of, by its place in the task. */
  readonly entry: number;
  readonly row: ReplyRow | undefined;
}

/** The rows of a task after the message of the person. */
function rowsOfTask(entries: readonly Shown[], facts: readonly BackgroundFacts[]): readonly Row[] {
  return entries.flatMap((entry, at): readonly Row[] => {
    if (entry.kind === 'user') {
      return [];
    }
    if (entry.kind === 'error' || entry.kind === 'notice') {
      return [
        {
          key: String(at),
          line: entry.kind === 'error' ? 'bad' : 'talk',
          entry: at,
          row: undefined,
        },
      ];
    }
    const parts: readonly ReplyPart[] =
      entry.parts !== undefined && usedTools(entry.parts)
        ? entry.parts
        : entry.text === ''
          ? []
          : [{ kind: 'text', text: entry.text }];
    const live = entry.kind === 'live';
    const rows = rowsOf(parts, live);
    // Only once the reply ended is it known which of its words were the last.
    const ended = entry.kind === 'reply' && entry.stopReason !== undefined;
    return rows.map((row, index) => ({
      key: `${String(at)} ${row.key}`,
      line: lineOf(row, {
        live,
        answer: ended && index === rows.length - 1,
        facts: facts[at] ?? {},
      }),
      entry: at,
      row,
    }));
  });
}

/** Whether the cursor is in an element, or text in it is marked: taking it away would lose that. */
function isHeld(element: Element): boolean {
  const marked = getSelection();
  return (
    element.contains(document.activeElement) ||
    (marked !== null && !marked.isCollapsed && marked.containsNode(element, true))
  );
}

/** How long the work of a task takes to fold, and a little more. */
const FOLDED_MS = 650;

/**
 * One message of the person, the work it began, and what came of it. Once
 * the next one began it folds: what the person wrote and the last words of
 * the reply stay as they were written, and the work between them is a stripe
 * that opens it again. It folds only when it has left the page at the top, so
 * that nothing in sight changes when a message is sent.
 */
const TaskView = memo(
  function TaskView({
    entries,
    first,
    facts: told,
    day,
    past: over,
    store,
    actions,
    register,
  }: {
    entries: readonly Shown[];
    /** The place of its first entry in the conversation. */
    first: number;
    facts: readonly string[];
    /** The day it began on, above the first task of that day. */
    day: string | undefined;
    /** Another task came after it, so it folds once it is out of sight. */
    past: boolean;
    store: ChatStore;
    actions: BoxActions;
    /** Receives the element that shows an entry's outcome. */
    register: (index: number, element: HTMLElement | null) => void;
  }): ReactNode {
    const task = useRef<HTMLDivElement>(null);
    const [folded, setFolded] = useState(over);
    // A message that was taken back leaves this one the last again: it opens,
    // and folds later only when it leaves the page once more.
    if (!over && folded) {
      setFolded(false);
    }
    const past = over && folded;
    const [open, setOpen] = useState(false);
    const shut = past && !open;
    // What is drawn while it happens comes in slowly. What was there already does not.
    const [rises] = useState(() => entries.some((entry) => entry.kind === 'live'));
    // The work of a folded task is not on the page, so a long chat stays light.
    const [drawn, setDrawn] = useState(!past);
    useEffect(() => {
      if (!shut) {
        setDrawn(true);
        return undefined;
      }
      const timer = setTimeout(() => {
        setDrawn(false);
      }, FOLDED_MS);
      return () => {
        clearTimeout(timer);
      };
    }, [shut]);
    useEffect(() => {
      const element = task.current;
      if (!over || past || element === null) {
        return undefined;
      }
      const root = element.closest('[role="log"]');
      const sight = new IntersectionObserver(
        ([seen]) => {
          if (
            seen?.isIntersecting === false &&
            // A panel that is hidden has no size, and says nothing of what was seen.
            (root?.clientHeight ?? 0) > 0 &&
            !isHeld(element)
          ) {
            setFolded(true);
            setDrawn(false);
          }
        },
        // What is below the page counts as seen, so that only leaving at the top is told.
        { root, rootMargin: '0px 0px 10000000px 0px' },
      );
      sight.observe(element);
      return () => {
        sight.disconnect();
      };
    }, [over, past]);
    const wasPast = useRef(past);
    useLayoutEffect(() => {
      if (past && !wasPast.current) {
        actions.settle();
      }
      wasPast.current = past;
    }, [past, actions]);
    // Messages sent into the work move when it opens or folds, and the last
    // words would move with them. The page moves along, so they stay in place.
    const words = useRef<HTMLDivElement>(null);
    const stood = useRef<number>(undefined);
    // At the top of a short chat the page cannot move that far. What was left
    // is taken off when it folds again, if the page is still where it was.
    const rest = useRef({ at: 0, by: 0 });
    useLayoutEffect(() => {
      const scroller = words.current?.closest('[role="log"]');
      if (words.current && scroller && stood.current !== undefined) {
        const before = scroller.scrollTop;
        const by =
          words.current.getBoundingClientRect().top -
          stood.current +
          (rest.current.at === before ? rest.current.by : 0);
        scroller.scrollTop = before + by;
        const at = scroller.scrollTop;
        // Parts of a pixel are the rounding of the page.
        rest.current = { at, by: Math.abs(before + by - at) < 1 ? 0 : before + by - at };
      }
      stood.current = undefined;
    }, [open]);
    const work = useId();
    const facts = told.map((one) => JSON.parse(one) as BackgroundFacts);
    const rows = rowsOfTask(entries, facts);
    const files = filesOf(entries);
    const [user] = entries;
    // The last words of the reply, which stay when the rest folds.
    const kept = past ? rows.findLast(({ row }) => row?.kind === 'text') : undefined;
    const inside = past ? rows.filter((row) => row !== kept && row.row !== undefined) : rows;
    const ends = past ? endsOf(entries) : [];
    const changes = entries.flatMap((entry) =>
      entry.kind === 'reply' && entry.changes !== undefined ? [entry.changes] : [],
    );
    const has = inside.length > 0 || changes.length > 0;
    const failed = past && entries.some((entry) => entry.kind === 'error');
    const toggle = (): void => {
      actions.hold();
      stood.current = words.current?.getBoundingClientRect().top;
      setOpen(!open);
    };
    const draw = ({ entry: at, row, key, line }: Row): ReactNode => {
      const entry = entries[at];
      if (entry === undefined) {
        return null;
      }
      if (row === undefined) {
        return (
          <LineRow key={key} line={line}>
            <p
              ref={(element) => {
                register(first + at, element);
              }}
              className="notice"
            >
              {entry.kind === 'error' || entry.kind === 'notice' ? entry.text : null}
            </p>
          </LineRow>
        );
      }
      return (
        <ReplyRowView
          key={key}
          row={row}
          line={line}
          live={entry.kind === 'live'}
          facts={facts[at] ?? {}}
          files={files}
          // Words that still come are drawn as text that grows.
          streaming={
            entry.kind === 'live' && entry.parts.at(-1)?.kind !== 'tool' && key === rows.at(-1)?.key
          }
          store={store}
          actions={actions}
        />
      );
    };
    return (
      <div ref={task} className={`task ${past ? 'past' : ''} ${rises ? 'rises' : ''}`}>
        {day !== undefined && <div className="day">{day}</div>}
        {past && user?.kind === 'user' && <Bubble text={user.text} look="past" />}
        {/* What the person sent into the work stays in sight. Opened, it stands where it was read. */}
        {shut &&
          rows.map(({ key, row }) =>
            row?.kind === 'answered' && row.joined === true ? (
              <Fragment key={key}>
                <Bubble text={row.text} look="past" />
                {row.note !== undefined && <p className="bubble-note">{row.note}</p>}
              </Fragment>
            ) : null,
          )}
        {past && (
          <div
            ref={words}
            className={`kept ${has ? 'opens' : ''}`}
            onClick={(event) => {
              const on = event.target as Element;
              // A link or a button in the reply does its own thing, and text can be marked.
              if (
                has &&
                on.closest('button, [role="link"]') === null &&
                getSelection()?.isCollapsed !== false
              ) {
                toggle();
              }
            }}
          >
            {has ? (
              <button
                type="button"
                className="stripe"
                aria-expanded={open}
                aria-controls={work}
                aria-label="The work of this reply"
                onClick={toggle}
              >
                {inside.map(({ key, line }) => (
                  <span key={key} className={`line-${line}`} />
                ))}
                {changes.length > 0 && <span className="line-file" />}
                {failed && <span className="line-bad" />}
              </button>
            ) : (
              <span className="stripe">
                <span className={failed ? 'line-bad' : 'line-talk'} />
              </span>
            )}
            <div className="kept-words">
              {kept?.row?.kind === 'text' && (
                <Words row={kept.row} streaming={false} files={files} store={store} />
              )}
              {ends.map((words, at) => (
                <p key={at} className="notice">
                  {words}
                </p>
              ))}
            </div>
            {kept?.row?.kind === 'text' && <CopyReply entry={entries[kept.entry]} store={store} />}
          </div>
        )}
        <div id={work} className={`roll ${shut ? '' : 'open'}`} inert={shut}>
          <div>
            {(drawn || !shut) && (
              <div className="work">
                {!past && user?.kind === 'user' && (
                  <LineRow line="talk">
                    <Bubble text={user.text} />
                  </LineRow>
                )}
                {entries.map((entry, at) => {
                  const own = inside.filter((row) => row.entry === at);
                  // The last words of a reply are the last of it: what it changed stands above them.
                  const changesAt =
                    !past && own.at(-1)?.row?.kind === 'text' ? own.length - 1 : own.length;
                  if (entry.kind !== 'reply' && entry.kind !== 'live') {
                    return own.map(draw);
                  }
                  const cut =
                    past || entry.kind === 'live' ? undefined : cutShort(entry.stopReason);
                  return (
                    <div key={at}>
                      <div className="reply-rows">
                        {/* Always drawn, so a reply that shows nothing is reported as such. */}
                        <div
                          ref={(element) => {
                            register(first + at, element);
                          }}
                        >
                          {/* One list, in which a row stays the same one when more comes after it. */}
                          {own.map(draw).toSpliced(
                            changesAt,
                            0,
                            entry.kind === 'reply' && entry.changes !== undefined && (
                              <div key="changes" className="comes-in">
                                <LineRow line="file">
                                  <ChangedFiles
                                    changes={entry.changes}
                                    store={store}
                                    actions={actions}
                                  />
                                </LineRow>
                              </div>
                            ),
                          )}
                        </div>
                        {entry.kind === 'reply' && !past && entry.text !== '' && (
                          <CopyReply entry={entry} store={store} />
                        )}
                      </div>
                      {cut !== undefined && (
                        <LineRow line="talk">
                          <p className="notice">{cut}</p>
                        </LineRow>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        {!past && <Resting shown={entries} />}
      </div>
    );
  },
  (one, other) =>
    one.first === other.first &&
    one.day === other.day &&
    one.past === other.past &&
    one.store === other.store &&
    one.actions === other.actions &&
    one.register === other.register &&
    one.entries.length === other.entries.length &&
    one.entries.every((entry, at) => entry === other.entries[at]) &&
    one.facts.join('\n') === other.facts.join('\n'),
);

/** How a task that is over ended, when it did not end by itself: it is said where the work was folded away too. */
function endsOf(entries: readonly Shown[]): readonly string[] {
  return entries.flatMap((entry) => {
    if (entry.kind === 'error' || entry.kind === 'notice') {
      return [entry.text];
    }
    if (entry.kind !== 'reply') {
      return [];
    }
    const cut = entry.stopReason === 'cancelled' ? 'Stopped.' : cutShort(entry.stopReason);
    return cut === undefined ? [] : [cut];
  });
}

/** The files a task worked on, so that their names in its text can be opened. */
function filesOf(entries: readonly Shown[]): string {
  const paths = entries.flatMap((entry) =>
    (partsOf(entry) ?? []).flatMap((part) =>
      part.kind === 'tool' &&
      part.target !== undefined &&
      ['read_file', 'edit_file', 'create_file'].includes(part.name)
        ? [part.target]
        : [],
    ),
  );
  // As text, which is the same while no other file is worked on.
  return [...new Set(paths)].join('\n');
}

/** A row with its part of the line at its left. There is no gap between two rows. */
function LineRow({ line, children }: { line: LineColor; children: ReactNode }): ReactNode {
  return (
    <div className="line-row">
      <div className="line" aria-hidden="true">
        <span className={`line-${line}`} />
      </div>
      <div className="line-body">{children}</div>
    </div>
  );
}

const ReplyRowView = memo(function ReplyRowView({
  row,
  line,
  live,
  facts,
  files,
  streaming,
  store,
  actions,
}: {
  row: ReplyRow;
  line: LineColor;
  live: boolean;
  facts: BackgroundFacts;
  files: string;
  streaming: boolean;
  store: ChatStore;
  actions: BoxActions;
}): ReactNode {
  return (
    <LineRow line={line}>
      {row.kind === 'text' && <Words row={row} streaming={streaming} files={files} store={store} />}
      {row.kind === 'asked' && <Question text={row.text} />}
      {row.kind === 'answered' && (
        <>
          <Bubble text={row.text} />
          {row.note !== undefined && <p className="bubble-note">{row.note}</p>}
        </>
      )}
      {row.kind === 'reads' && <Reads steps={row.steps} live={live} actions={actions} />}
      {row.kind === 'files' && <Files steps={row.steps} actions={actions} />}
      {row.kind === 'step' && (
        <StepBox
          note={row.step}
          live={live}
          fact={facts[String(row.step.call)]}
          actions={actions}
        />
      )}
    </LineRow>
  );
}, sameRow);

/** Rows are made anew each time the reply grows. One that says the same is not drawn again. */
function sameRow(
  one: { row: ReplyRow; facts: BackgroundFacts } & Record<string, unknown>,
  other: typeof one,
): boolean {
  const { row: a, facts: before, ...rest } = one;
  const { row: b, facts: after, ...others } = other;
  if (Object.keys(rest).some((name) => rest[name] !== others[name])) {
    return false;
  }
  if (a.kind === 'text' || a.kind === 'asked') {
    return a.kind === b.kind && a.text === b.text;
  }
  if (a.kind === 'answered') {
    return a.kind === b.kind && a.text === b.text && a.note === b.note;
  }
  const steps = (row: ReplyRow) =>
    row.kind === 'step'
      ? [row.step]
      : row.kind === 'reads' || row.kind === 'files'
        ? row.steps
        : [];
  const [own, now] = [steps(a), steps(b)];
  return (
    a.kind === b.kind &&
    own.length === now.length &&
    own.every(
      (step, at) =>
        step === now[at] &&
        JSON.stringify(before[String(step.call)]) === JSON.stringify(after[String(step.call)]),
    )
  );
}

/**
 * What the person is asked, under the box of what it is about. It is the only
 * bold thing the page itself makes, and is drawn as plain text: the words can
 * be those of the model, and what would be done is in the box.
 */
function Question({ text }: { text: string }): ReactNode {
  return (
    <p className="question" dir="auto">
      <strong>
        <Pieces pieces={linePieces(text)} />
      </strong>
    </p>
  );
}

/** Words of the model. */
function Words({
  row,
  streaming,
  files,
  store,
}: {
  row: Extract<ReplyRow, { kind: 'text' }>;
  streaming: boolean;
  files: string;
  store: ChatStore;
}): ReactNode {
  return (
    <div className="words">
      <ReplyText text={row.text} streaming={streaming} files={files} store={store} />
    </div>
  );
}

/** The text of a reply, drawn again only when it has changed, since turning Markdown into a page is slow. */
const ReplyText = memo(function ReplyText({
  text,
  streaming,
  files,
  store,
}: {
  text: string;
  streaming: boolean;
  /** The files the task worked on, a line for each. */
  files: string;
  store: ChatStore;
}): ReactNode {
  return (
    <Markdown
      text={text}
      streaming={streaming}
      files={files}
      onCopy={(copied) => store.copy(copied)}
      onOpenLink={(url) => {
        store.openLink(url);
      }}
      onOpenFile={(path, line) => {
        store.openFile(path, line);
      }}
    />
  );
});

/** The word that copies a reply. It shows while the pointer is over the reply, and when it is reached by a key. */
function CopyReply({ entry, store }: { entry: Shown | undefined; store: ChatStore }): ReactNode {
  return entry?.kind !== 'reply' ? null : (
    <div className="copy-reply">
      <CopyButton label="Copy reply" onCopy={() => store.copy(entry.text)} />
    </div>
  );
}

/** The most lines of a message that are in sight before the person asks for the rest. */
const BUBBLE_LINES = 8;

/** What the person wrote. A very long message shows its first lines. */
function Bubble({
  text,
  look = '',
}: {
  text: string;
  /** Of a folded task, or not read yet. */
  look?: 'past' | 'waits' | '';
}): ReactNode {
  const words = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [whole, setWhole] = useState(false);
  useLayoutEffect(() => {
    const element = words.current;
    if (element === null) {
      return undefined;
    }
    const sizes = new ResizeObserver(() => {
      if (!element.classList.contains('whole')) {
        setLong(element.scrollHeight > element.clientHeight + 1);
      }
    });
    sizes.observe(element);
    return () => {
      sizes.disconnect();
    };
  }, [text]);
  return (
    <div className={`bubble-row ${look}`}>
      <div className="bubble">
        <div
          ref={words}
          className={`bubble-words ${whole ? 'whole' : ''}`}
          style={{ WebkitLineClamp: whole ? 'none' : BUBBLE_LINES }}
        >
          {text}
        </div>
        {long && (
          <button
            type="button"
            className="more"
            aria-expanded={whole}
            onClick={() => {
              setWhole(!whole);
            }}
          >
            {whole ? 'less' : 'more'}
          </button>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ what waits

/** The most of a message that is said with a control for it. */
const NAMED = 60;

/**
 * The messages that wait, under the work they were sent into: those kept for
 * later, and those the model has not read. A press on one, or its plain word,
 * brings it back into the message box.
 */
function Waiting({ items, store }: { items: readonly SentNote[]; store: ChatStore }): ReactNode {
  return (
    <div className="waiting" role="group" aria-label="Messages that wait">
      {items.map(({ key, text, state, late }, at) => {
        const named = text.length > NAMED ? `${text.slice(0, NAMED)}…` : text;
        return (
          <div key={key} className="waits-item">
            {state === 'next' && (
              // Said of each, and shown above the first.
              <div className={items[at - 1]?.state === 'next' ? 'sr-only' : 'waits-word'}>Next</div>
            )}
            <div
              className={late === true ? '' : 'waits-press'}
              onClick={(event) => {
                if (
                  late !== true &&
                  (event.target as Element).closest('.bubble') !== null &&
                  (event.target as Element).closest('button') === null &&
                  getSelection()?.isCollapsed !== false
                ) {
                  store.takeBack(key, true);
                }
              }}
            >
              <Bubble text={text} look="waits" />
            </div>
            <div className="waits-foot">
              {state === 'unread' && <span>{late === true ? STAYS : 'Not read yet'}</span>}
              {late !== true && <AskBack id={key} named={named} store={store} />}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The words by which a message that waits is asked back. */
function AskBack({ id, named, store }: { id: number; named: string; store: ChatStore }): ReactNode {
  const words = useRef<HTMLSpanElement>(null);
  // They go once the model has read the message, also from under the cursor,
  // which would then be nowhere.
  useLayoutEffect(() => {
    const element = words.current;
    return () => {
      if (element?.contains(document.activeElement) === true) {
        store.toComposer();
      }
    };
  }, [store]);
  return (
    <span ref={words} className="waits-words">
      <button
        type="button"
        aria-label={`Edit: ${named}`}
        onClick={() => {
          store.takeBack(id, true);
        }}
      >
        Edit
      </button>
      <button
        type="button"
        aria-label={`Remove: ${named}`}
        onClick={() => {
          store.takeBack(id, false);
        }}
      >
        Remove
      </button>
    </span>
  );
}

// ---------------------------------------------------------------- the status

/** How long text may stand still before the status no longer says that it is written. */
export const TEXT_PAUSE_MS = 1500;

/** The dot at the end of the line and the few words beside it, while a reply is written. */
function StatusLine({ pending }: { pending: Pending }): ReactNode {
  const { parts, thinking, startedAt, reply } = pending;
  const facts = useMemo(
    () => JSON.parse(backgroundFacts([parts])[0] ?? '{}') as BackgroundFacts,
    [parts],
  );
  const now = statusOf(parts, thinking, (call) => facts[String(call)]?.command);
  const typing = now.words === 'Typing';
  const [still, setStill] = useState('');
  useEffect(() => {
    if (!typing) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setStill(reply);
    }, TEXT_PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [typing, reply]);
  // Text that has stopped coming while the reply goes on: the model thinks.
  const paused = typing && still === reply && reply !== '';
  const about = paused ? `${now.about} paused` : now.about;
  // When the thing at work began. What was there when the chat was shown
  // began at a time nobody knows here, and has no clock.
  const [since, setSince] = useState<{ about: string; at: number | undefined }>(() => ({
    about,
    at: parts.length === 0 && thinking.length === 0 ? startedAt : undefined,
  }));
  if (since.about !== about) {
    setSince({ about, at: performance.now() });
  }
  return (
    <div className="status" aria-hidden="true">
      <Dot color={now.color} rests={now.rests} />
      {now.asks === true ? (
        <Question text={now.words} />
      ) : (
        <div className={`status-words status-${now.color}`}>
          {paused ? 'Thinking' : now.words}
          {!now.rests && since.at !== undefined && <Clock key={about} startedAt={since.at} />}
        </div>
      )}
    </div>
  );
}

/** How long the thing at work has gone on, counting up, once it takes a while. */
function Clock({ startedAt }: { startedAt: number }): ReactNode {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(performance.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const elapsed = now - startedAt;
  return elapsed < CLOCK_AFTER_MS ? null : (
    <span className="clock">{`, ${formatElapsed(elapsed)}`}</span>
  );
}

/**
 * The end of the line of a task that is over, and how it went. It takes the
 * place of the status and stays with the task when the next one begins. A
 * screen reader hears it here, after the reply it is about.
 */
function Resting({ shown }: { shown: readonly Shown[] }): ReactNode {
  const ending = endingOf(shown);
  if (ending === undefined) {
    return null;
  }
  const { words, took } = ending;
  return (
    <div
      className={`status ends-${words === 'Done' ? 'well' : words === 'Failed' ? 'bad' : 'early'}`}
    >
      <Dot color="answer" rests />
      <div className="status-words status-rests">
        {words}
        {took !== undefined && <span className="took">{` ${took}`}</span>}
      </div>
    </div>
  );
}

function Dot({ color, rests }: { color: Status['color']; rests: boolean }): ReactNode {
  return (
    <div className="dot-place" aria-hidden="true">
      <div className={`dot ${rests ? 'rests' : `works status-${color}`}`} />
    </div>
  );
}
