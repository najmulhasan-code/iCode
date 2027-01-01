/**
 * When a scene moves and when it is drawn.
 *
 * The code of a scene moves things as it would on any page: with an animation
 * loop, with `requestAnimationFrame` or with a timer. All of these go through
 * this clock. So a scene that does not move costs nothing, one that is out of
 * view or resting stops, and its time stands still until it goes on.
 */

/** The longest time that the camera turns by itself from one picture to the next. */
const LONGEST_TURN_MS = 250;
/** The longest wait that a browser takes for a timer. A longer one rings at once. */
const LONGEST_TIMER_MS = 0x7fffffff;

export interface Clock {
  /**
   * Runs the first step of all movement and draws, without waiting for the
   * screen. In between, it asks whether there is anything to draw, and says it.
   */
  begin(settle: () => boolean): boolean;
  drawSoon(): void;
  show(shown: boolean): void;
  /** Stops the movement or lets it go on. The scene can still be turned. */
  rest(resting: boolean): void;
  /** Ends all movement for good. */
  end(): void;
}

export function takeClock(steps: {
  /** Turns the camera as far as it turns by itself, and says whether it goes on. */
  readonly turn: (seconds: number, resting: boolean) => boolean;
  readonly draw: () => void;
  readonly failed: (error: unknown) => void;
}): Clock {
  const nextFrame = window.requestAnimationFrame.bind(window);
  const now = performance.now.bind(performance);
  const later = window.setTimeout.bind(window);
  const often = window.setInterval.bind(window);
  const stop = window.clearTimeout.bind(window);
  const asked = new Map<number, FrameRequestCallback>();
  let lastId = 0;
  let begun = false;
  let waiting = false;
  let shown = true;
  let resting = false;
  let ended = false;
  /** Whether the scene has moved since it began. One that rests from the start has not. */
  let moved = false;
  let changed = false;
  let turning = false;
  let hidden = document.hidden;
  /** When the time of the scene was last taken, and what it was then. */
  let last = now();
  let time = last;

  const timeNow = (): number => (resting || !shown || hidden ? time : time + now() - last);
  /** Takes the time. Done before it stops or goes on, so that none is lost or added. */
  const takeTime = (): void => {
    time = timeNow();
    last = now();
  };
  const move = (): void => {
    const passed = Math.min(now() - last, LONGEST_TURN_MS);
    takeTime();
    changed = false;
    if (!resting) {
      const due = [...asked.values()];
      asked.clear();
      for (const run of due) {
        try {
          run(performance.now());
        } catch (error) {
          steps.failed(error);
        }
      }
    }
    turning = steps.turn(passed / 1000, resting);
  };
  const next = (): void => {
    const wanted = changed || turning || (!resting && asked.size > 0);
    if (begun && shown && wanted && !waiting) {
      waiting = true;
      nextFrame(() => {
        waiting = false;
        move();
        steps.draw();
        next();
      });
    }
  };
  const drawSoon = (): void => {
    changed = true;
    next();
  };

  /** The timers that came due while the scene stood still, by their numbers, and how each goes on. */
  const held = new Map<number, () => void>();
  /** The numbers that the browser has for timers that were set again. */
  const again = new Map<number, number>();
  const goOn = (): void => {
    const all = [...held.values()];
    held.clear();
    for (const start of all) {
      start();
    }
  };
  const forget = (id?: number): void => {
    stop(again.get(id ?? 0) ?? id);
    again.delete(id ?? 0);
    held.delete(id ?? 0);
  };

  document.addEventListener('visibilitychange', () => {
    takeTime();
    hidden = document.hidden;
    goOn();
  });
  performance.now = timeNow;
  window.requestAnimationFrame = (run) => {
    lastId += 1;
    if (!ended) {
      asked.set(lastId, run);
      next();
    }
    return lastId;
  };
  window.cancelAnimationFrame = (id) => {
    asked.delete(id);
  };
  // What a timer changes is seen only when the scene is drawn again.
  window.setTimeout = ((run: (...parts: unknown[]) => void, ms?: number, ...parts: unknown[]) => {
    const wait = Number(ms) > 0 && Number(ms) <= LONGEST_TIMER_MS ? Number(ms) : 0;
    const due = timeNow() + wait;
    // What the code put off while it ran can be a part of the scene, and not its
    // movement. So it comes once also in a scene that rests from the start.
    const first = !begun;
    const ring = (): void => {
      const left = due - timeNow();
      if (begun && !ended && (!shown || hidden || (resting && (moved || !first)))) {
        held.set(id, () => {
          again.set(id, later(ring, left));
        });
      } else if (begun && !resting && left > 1) {
        // The scene stood still for a part of this time.
        again.set(id, later(ring, left));
      } else {
        again.delete(id);
        if (!ended) {
          run(...parts);
          drawSoon();
        }
      }
    };
    const id = later(ring, wait);
    return id;
  }) as typeof window.setTimeout;
  // A page can end a timer of either kind with both of these.
  window.clearTimeout = forget as typeof window.clearTimeout;
  window.clearInterval = forget as typeof window.clearInterval;
  window.setInterval = ((run: (...parts: unknown[]) => void, ms?: number, ...parts: unknown[]) =>
    often(() => {
      if (!ended && shown && !resting) {
        run(...parts);
        drawSoon();
      }
    }, ms)) as typeof window.setInterval;

  return {
    begin(settle) {
      move();
      begun = settle();
      if (begun) {
        steps.draw();
        next();
      }
      return begun;
    },
    drawSoon,
    show(now) {
      takeTime();
      shown = now;
      goOn();
      next();
    },
    rest(now) {
      takeTime();
      resting = now;
      moved ||= !now;
      goOn();
      drawSoon();
    },
    end() {
      ended = true;
      asked.clear();
      held.clear();
    },
  };
}
