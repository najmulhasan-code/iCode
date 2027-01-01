import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubFrames } from '../framesForTests';
import type { Look } from '../messages';
import type { Still } from './messages';
import type { SceneState } from './runner';

/** What the scene gives when it is asked for its picture, one after the other. Nothing is a picture that is late. */
const pictures: (Still | undefined | Promise<Still>)[] = [];
let ended = 0;

vi.mock('./live', () => ({
  startScene: (_place: unknown, _order: unknown, tell: { drawn: () => void }) => {
    queueMicrotask(tell.drawn);
    return {
      frame: { classList: { add: () => undefined } },
      show: () => undefined,
      picture: () => Promise.resolve(pictures.shift()),
      end: () => {
        ended += 1;
      },
    };
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  stubFrames();
  vi.stubGlobal('document', {
    activeElement: null,
    querySelector: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  pictures.length = 0;
  ended = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A scene that ran, and then was out of sight for so long that it is asked for its last picture. */
async function away(code: string, ms = 20_500) {
  const { SceneRunner } = await import('./runner');
  let state: SceneState | undefined;
  const place = { toggleAttribute: () => false, contains: () => false } as unknown as HTMLElement;
  const runner = new SceneRunner(place, code, {} as Look, (now) => {
    state = now;
  });
  runner.setInView(true);
  await vi.advanceTimersByTimeAsync(3_500);
  expect(state?.running).toBe(true);
  runner.setInView(false);
  await vi.advanceTimersByTimeAsync(ms);
  return { runner, state: () => state };
}

it('leaves the picture it gave before when the last one is late', async () => {
  const before = { view: {} } as Still;
  pictures.push(before, undefined);
  expect((await away('a')).state()).toEqual({ running: false, still: before });
  expect(ended).toBe(1);
});

it('is asked again for a picture when it gave none yet', async () => {
  const last = { view: {} } as Still;
  pictures.push(undefined, undefined, undefined, last);
  expect((await away('b')).state()).toEqual({ running: false, still: last });
  expect(ended).toBe(1);
});

it('lets go of the pixels of all but the last 12 pictures, also in scenes that ended', async () => {
  const stills: (Still | undefined)[] = [];
  for (let scene = 0; scene < 14; scene += 1) {
    const still = { pixels: new ArrayBuffer(4), view: {} } as Still;
    pictures.push(still, still);
    stills.push((await away(`scene ${String(scene)}`)).state()?.still);
  }
  expect(stills.map((still) => still?.pixels.byteLength)).toEqual([
    0,
    0,
    ...Array<number>(12).fill(4),
  ]);
});

/** Has the next picture come only when it is given. */
function pictureToCome(): (still: Still) => void {
  let give: (still: Still) => void = () => undefined;
  pictures.push(
    new Promise((resolve) => {
      give = resolve;
    }),
  );
  return (still) => {
    give(still);
  };
}

it('goes on when it comes back into view while its last picture is asked for', async () => {
  const still = { view: {} } as Still;
  pictures.push(still);
  const give = pictureToCome();
  const { runner, state } = await away('c');
  runner.setInView(true);
  give(still);
  await vi.advanceTimersByTimeAsync(100);
  expect(state()).toEqual({ running: true });
  expect(ended).toBe(0);
  runner.end();
});

it('starts again when it comes back into view while it makes room for another one', async () => {
  const { MOST_RUNNING, takeSeat, started } = await import('./seats');
  const still = { view: {} } as Still;
  pictures.push(still);
  const give = pictureToCome();
  const { runner, state } = await away('d', 1_000);
  for (let other = 0; other < MOST_RUNNING; other += 1) {
    const seat = { inView: () => true, start: vi.fn(), giveUp: vi.fn(), leave: vi.fn() };
    takeSeat(seat);
    started(seat);
  }
  runner.setInView(true);
  give(still);
  await vi.advanceTimersByTimeAsync(100);
  expect(ended).toBe(1);
  expect(state()).toEqual({ running: true });
});
