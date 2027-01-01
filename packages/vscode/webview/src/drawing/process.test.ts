import { beforeEach, expect, it, vi } from 'vitest';
import { endProcess, framesAreBack, framesAreGone, keepFrames, othersAtWork } from './process';

beforeEach(() => {
  vi.useFakeTimers();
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
