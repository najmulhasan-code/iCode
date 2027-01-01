import {
  Fragment,
  type ReactNode,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { BoxActions } from '../tools/boxes';
import { ChangedFiles } from '../tools/changes';
import { Bubble } from './bubble';
import { CopyReply, LineRow, ReplyRowView, Words } from './replyRowView';
import {
  type BackgroundFacts,
  type LineColor,
  type ReplyRow,
  lineOf,
  partsOf,
  rowsOf,
} from './replyRows';
import { Resting } from './statusLine';
import type { ChatStore } from '../store';
import type { Shown } from './tasks';
import { cutShort } from './timing';
import { type ReplyPart, usedTools } from '../../../src/chats/replyParts';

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
export const TaskView = memo(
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
        {past && user?.kind === 'user' && (
          <Bubble text={user.text} images={user.images} look="past" />
        )}
        {/* What the person sent into the work stays in sight. Opened, it stands where it was read. */}
        {shut &&
          rows.map(({ key, row }) =>
            row?.kind === 'answered' && row.joined === true ? (
              <Fragment key={key}>
                <Bubble text={row.text} images={row.images} look="past" />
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
                <Words row={kept.row} streaming={false} live={false} files={files} store={store} />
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
                    <Bubble text={user.text} images={user.images} />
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
