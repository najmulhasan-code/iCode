import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { OWN_NUMBERS } from '../../../src/panelProtocol';
import type { BoxActions } from '../tools/boxes';
import { backgroundFacts, partsOf } from './replyRows';
import { StatusLine } from './statusLine';
import type { ChatState, ChatStore } from '../store';
import { TaskView } from './taskView';
import { type Shown, daysOf, newestOf, tasksOf } from './tasks';
import { wantsStillness } from '../display/motion';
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
