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
  const asked = new Map<number, FrameRequestCallback>();
  let lastId = 0;
  let begun = false;
  let waiting = false;
  let shown = true;
  let resting = false;
  let ended = false;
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

  document.addEventListener('visibilitychange', () => {
    takeTime();
    hidden = document.hidden;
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
  window.setTimeout = ((run: (...parts: unknown[]) => void, ms?: number, ...parts: unknown[]) =>
    later(() => {
      if (!ended) {
        run(...parts);
        drawSoon();
      }
    }, ms)) as typeof window.setTimeout;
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
      next();
    },
    rest(now) {
      takeTime();
      resting = now;
      drawSoon();
    },
    end() {
      ended = true;
      asked.clear();
    },
  };
}
