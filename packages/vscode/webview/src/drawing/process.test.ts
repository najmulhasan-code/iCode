import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubFrames } from './framesForTests';
import { endProcess, framesAreBack, framesAreGone, keepFrames, othersAtWork } from './process';

beforeEach(() => {
  vi.useFakeTimers();
  stubFrames();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('is without frames for a moment, and what was at work is tried before the others come back', async () => {
  const log: string[] = [];
  const keeper = (name: string) => ({
    leave: () => log.push(`${name} leaves`),
    comeBack: () => log.push(`${name} is back`),
  });
  keepFrames(keeper('scene'));
  const room = {
    ...keeper('room'),
    atWork: () => true,
    prove: async () => {
      // One that is stuck again is found out here, and does not start all of it anew.
      endProcess();
      await Promise.resolve();
      log.push(`room proves, frames gone: ${String(framesAreGone())}`);
    },
  };
  const forget = keepFrames(room);
  expect(othersAtWork(room)).toBe(false);

  endProcess();
  expect(log).toEqual(['scene leaves', 'room leaves']);
  void framesAreBack().then(() => log.push('frames can be made'));
  await vi.runAllTimersAsync();
  expect(log.slice(2)).toEqual([
    'room proves, frames gone: true',
    'scene is back',
    'room is back',
    'frames can be made',
  ]);
  forget();
});

it('has no frame come back while the browser still puts new ones into the stuck process', async () => {
  const comeBack = vi.fn();
  const forget = keepFrames({ leave: () => undefined, comeBack });
  stubFrames(2);
  endProcess();
  await vi.advanceTimersByTimeAsync(2_500);
  expect(comeBack).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(comeBack).toHaveBeenCalledOnce();
  forget();
});
