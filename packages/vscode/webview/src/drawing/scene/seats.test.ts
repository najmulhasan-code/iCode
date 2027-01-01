import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubFrames } from '../framesForTests';
import type { Seat } from './seats';

let seats: typeof import('./seats');

beforeEach(async () => {
  vi.useFakeTimers();
  stubFrames();
  vi.resetModules();
  seats = await import('./seats');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A scene that only notes what is asked of it. */
function scene(name: string, log: string[], inView = true): Seat {
  const seat: Seat = {
    inView: () => inView,
    start: () => log.push(`${name} starts`),
    giveUp: () => {
      log.push(`${name} gives up`);
      seats.leaveSeat(seat);
    },
    leave: (found) => log.push(`${name} leaves${found ? ', not to blame' : ''}`),
  };
  return seat;
}

function run(names: readonly string[], log: string[]): Seat[] {
  return names.map((name) => {
    const seat = scene(name, log);
    seats.takeSeat(seat);
    seats.started(seat);
    return seat;
  });
}

describe('the scenes that run', () => {
  it('start one after the other', () => {
    const log: string[] = [];
    const [a, b] = [scene('a', log), scene('b', log)];
    seats.takeSeat(a);
    seats.takeSeat(b);
    expect(log).toEqual(['a starts']);
    seats.started(a);
    expect(log).toEqual(['a starts', 'b starts']);
  });

  it('make room for a new one, those out of view first', () => {
    const log: string[] = [];
    run(['a', 'b'], log);
    const away = scene('away', log, false);
    seats.takeSeat(away);
    seats.started(away);
    run(['c', 'd'], log);
    expect(log.slice(-2)).toEqual(['away gives up', 'd starts']);
    run(['e'], log);
    expect(log.slice(-2)).toEqual(['a gives up', 'e starts']);
  });

  it('ask another one while the first still leaves its picture', () => {
    const log: string[] = [];
    const slow: Seat = { ...scene('slow', log), giveUp: () => log.push('slow is going') };
    seats.takeSeat(slow);
    seats.started(slow);
    run(['a', 'b', 'c'], log);
    log.length = 0;
    run(['d', 'e'], log);
    expect(log).toEqual(['slow is going', 'd starts', 'a gives up', 'e starts']);
  });

  it('all start again, one by one, when it is not known which one is stuck', async () => {
    const log: string[] = [];
    const [a, b] = run(['a', 'b'], log) as [Seat, Seat];
    log.length = 0;
    expect(seats.isStuck(a)).toBe(false);
    expect(log).toEqual(['a leaves', 'b leaves']);
    await vi.runAllTimersAsync();
    expect(log.slice(2)).toEqual(['a starts']);
    expect(seats.hasToProve()).toBe(true);
    // The others are silent as well while the one that starts is stuck.
    expect(seats.isStuck(b)).toBe(false);
    expect(seats.isStuck(a)).toBe(true);
    seats.leaveSeat(a);
    seats.started(b);
    log.length = 0;
    seats.endStuck();
    expect(log).toEqual(['b leaves, not to blame']);
  });

  it('all start again when one that runs may hold up the one that starts', () => {
    const log: string[] = [];
    const [a] = run(['a'], log) as [Seat];
    seats.takeSeat(scene('b', log));
    expect(seats.isStuck(a)).toBe(false);
    expect(log.slice(-2)).toEqual(['a leaves', 'b leaves']);
  });

  it('are waited for by who wants to know what came of them', async () => {
    const log: string[] = [];
    const [a, b] = [scene('a', log), scene('b', log)];
    seats.takeSeat(a);
    seats.takeSeat(b);
    void seats.allStarted().then(() => log.push('all started'));
    await Promise.resolve();
    expect(log).toEqual(['a starts']);
    seats.started(a);
    seats.started(b);
    await Promise.resolve();
    expect(log).toEqual(['a starts', 'b starts', 'all started']);
  });

  it('that is alone and does not answer is the one that is stuck', () => {
    const [a] = run(['a'], []) as [Seat];
    expect(seats.isStuck(a)).toBe(true);
  });
});
