import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubFrames } from '../framesForTests';
import type { Look } from '../messages';
import type { Still } from './messages';
import type { SceneState } from './runner';

/** What the scene gives when it is asked for its picture, one after the other. Nothing is a picture that is late. */
const pictures: (Still | undefined)[] = [];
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

/** A scene that ran, and then was out of sight for so long that it is ended. */
async function away(code: string): Promise<SceneState | undefined> {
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
  await vi.advanceTimersByTimeAsync(20_500);
  return state;
}

it('leaves the picture it gave before when the last one is late', async () => {
  const before = { view: {} } as Still;
  pictures.push(before, undefined);
  expect(await away('a')).toEqual({ running: false, still: before });
  expect(ended).toBe(1);
});

it('is asked again for a picture when it gave none yet', async () => {
  const last = { view: {} } as Still;
  pictures.push(undefined, undefined, undefined, last);
  expect(await away('b')).toEqual({ running: false, still: last });
  expect(ended).toBe(1);
});
