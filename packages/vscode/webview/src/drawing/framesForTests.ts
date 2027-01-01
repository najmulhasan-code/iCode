import { vi } from 'vitest';

/**
 * Stands in for the page where a test has none: frames that load at once.
 *
 * @param stuck How many of the first ones never load, as in a process that is stuck.
 */
export function stubFrames(stuck = 0): void {
  let left = stuck;
  vi.stubGlobal('document', {
    createElement: () =>
      Object.assign(new EventTarget(), { setAttribute: () => undefined, remove: () => undefined }),
    body: {
      append: (frame: EventTarget) => {
        left -= 1;
        if (left < 0) {
          frame.dispatchEvent(new Event('load'));
        }
      },
    },
  });
}
