import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type Clock, takeClock } from './clock';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { hidden: false, addEventListener: () => undefined });
  vi.stubGlobal('window', {
    requestAnimationFrame: (run: () => void) => setTimeout(run, 16),
    setTimeout,
    setInterval,
    clearTimeout,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A scene whose code does `code`, and that rests from the start or moves. */
function begun(code: () => void, rests = false): Clock {
  const clock = takeClock({ turn: () => false, draw: () => undefined, failed: () => undefined });
  code();
  clock.begin(() => true);
  clock.rest(rests);
  return clock;
}

it.each<[string, (clock: Clock, stands: boolean) => void]>([
  [
    'rests',
    (clock, stands) => {
      clock.rest(stands);
    },
  ],
  [
    'is out of view',
    (clock, stands) => {
      clock.show(!stands);
    },
  ],
])('the timers of a scene that %s wait, and go on with the time they had left', (_, stand) => {
  const rung: string[] = [];
  const clock = begun(() => {
    window.setTimeout(() => rung.push('one'), 1_000);
    window.setTimeout(() => rung.push('two'), 2_000);
    const never = window.setTimeout(() => rung.push('never'), 1_500);
    window.setTimeout(() => {
      window.clearTimeout(never);
    }, 1_400);
  });
  vi.advanceTimersByTime(500);
  stand(clock, true);
  vi.advanceTimersByTime(10_000);
  expect(rung).toEqual([]);

  stand(clock, false);
  vi.advanceTimersByTime(490);
  expect(rung).toEqual([]);
  vi.advanceTimersByTime(20);
  expect(rung).toEqual(['one']);
  vi.advanceTimersByTime(980);
  expect(rung).toEqual(['one']);
  vi.advanceTimersByTime(20);
  expect(rung).toEqual(['one', 'two']);
});

it('a scene that rests from the start has what its code put off, and no movement made of timers', () => {
  let steps = 0;
  const step = (): void => {
    steps += 1;
    window.setTimeout(step, 20);
  };
  const clock = begun(() => {
    window.setTimeout(step, 100);
  }, true);
  vi.advanceTimersByTime(5_000);
  expect(steps).toBe(1);
  clock.rest(false);
  vi.advanceTimersByTime(1_000);
  expect(steps).toBeGreaterThan(10);
});
