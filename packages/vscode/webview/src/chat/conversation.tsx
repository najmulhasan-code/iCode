import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import { OWN_NUMBERS } from '../../../src/panelProtocol';
import type { BoxActions } from '../tools/boxes';
import { useFollow } from './followEnd';
import { useLayAhead } from './layAhead';
import { backgroundFacts, partsOf } from './replyRows';
import { StatusLine } from './statusLine';
import type { ChatState, ChatStore } from '../store';
import { TaskView } from './taskView';
import { type Shown, daysOf, newestOf, tasksOf } from './tasks';
import { Waiting } from './waiting';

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
  useLayAhead(scroller, content, state.chatKey, tasks.length);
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
