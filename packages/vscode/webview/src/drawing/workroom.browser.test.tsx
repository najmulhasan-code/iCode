import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Look } from './messages';
import { endProcess } from './process';
import { DRAW_MS, drawPicture } from './workroom';

/** Stands in for the libraries: it never answers to one text, and answers any other at once. */
vi.mock('./inside/pictures?frame-script', () => ({
  default: `workroomPort.onmessage = ({ data }) => {
    if (data.text === 'endless') return;
    workroomPort.postMessage({ id: data.text === 'forged' ? -1 : data.id, result: { drawn: {
      markup: data.text, css: '', width: 10, height: 10, leastScale: 1, ground: 'rgb(0, 0, 0)' } } });
  };
  workroomPort.postMessage('ready')`,
}));

const look = { font: 'sans-serif' } as Look;
const draw = (text: string) => drawPicture('picture', text, 200, look);
const rooms = (): number => document.querySelectorAll('.workroom').length;

describe('the frame that draws', () => {
  // The times here are those of a picture. Other tests can hold up the loading beside them for longer.
  beforeAll(() => import('./inside/pictures?frame-script').then(() => undefined), 60_000);

  beforeEach(() => {
    expect(rooms()).toBeLessThanOrEqual(1);
  });

  it('is not there before the first picture', () => {
    expect(rooms()).toBe(0);
  });

  it(
    'ends with a picture that never ends, and the next one is drawn in a new one',
    async () => {
      const endless = draw('endless');
      const next = draw('next');
      await expect.poll(rooms, { timeout: DRAW_MS }).toBe(1);
      const first = document.querySelector('.workroom');

      expect(await endless).toEqual({ notDrawn: { why: 'it took longer than 8 seconds to draw' } });
      expect(await next).toMatchObject({ drawn: { markup: 'next' } });
      expect(first?.isConnected).toBe(false);
      expect(rooms()).toBe(1);
    },
    DRAW_MS * 3,
  );

  it('is replaced when it says something else than an answer to the order', async () => {
    expect(await draw('forged')).toHaveProperty('notDrawn');
    expect(rooms()).toBe(0);
    expect(await draw('after')).toMatchObject({ drawn: { markup: 'after' } });
  });

  it('draws a picture again that was not done when every frame had to go', async () => {
    const interrupted = draw('interrupted');
    await expect.poll(rooms).toBe(1);
    endProcess();
    expect(rooms()).toBe(0);
    expect(await interrupted).toMatchObject({ drawn: { markup: 'interrupted' } });
  });

  it('leaves out a picture that is no longer wanted when its turn comes', async () => {
    const unwanted = new AbortController();
    const first = draw('first');
    let came = false;
    void drawPicture('picture', 'gone', 200, look, unwanted.signal).then(() => {
      came = true;
    });
    unwanted.abort();
    await first;
    await draw('last');

    expect(came).toBe(false);
  });
});
