import { type RefObject, useEffect, useRef } from 'react';

/** How far beyond what is in sight tasks are laid out, in heights of the page. */
const AHEAD = 2;

/**
 * Lays out the tasks around what is in sight before the person gets there.
 * Far away a task is only a place of a guessed height, so that a long chat
 * stays light. One that took its real height while its end comes into sight
 * would push that end away below. Out of sight above, the browser moves the
 * page along with it, and what is read stays where it is.
 */
export function useLayAhead(
  scroller: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
  chat: number | null,
  tasks: number,
): void {
  const near = useRef<IntersectionObserver>(undefined);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (seen) => {
        for (const { target, isIntersecting } of seen) {
          (target as HTMLElement).style.contentVisibility = isIntersecting ? 'visible' : '';
        }
      },
      { root: scroller.current, rootMargin: `${String(AHEAD * 100)}% 0px` },
    );
    near.current = observer;
    return () => {
      observer.disconnect();
    };
  }, [scroller]);
  useEffect(() => {
    // One that is watched already is not watched twice.
    for (const task of content.current?.querySelectorAll(':scope > .task') ?? []) {
      near.current?.observe(task);
    }
  }, [content, chat, tasks]);
}
