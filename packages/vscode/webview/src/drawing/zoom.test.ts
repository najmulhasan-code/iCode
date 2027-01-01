import { describe, expect, it } from 'vitest';
import { fitting, moved, zoomed } from './zoom';

describe('a picture in a tab of its own', () => {
  it('fills the space, in the middle of it', () => {
    expect(fitting({ width: 100, height: 100 }, { width: 864, height: 464 })).toEqual({
      x: 232,
      y: 32,
      scale: 4,
    });
  });

  it('keeps what is under the pointer there while it grows', () => {
    const place = zoomed({ x: 10, y: 20, scale: 1 }, 2, { x: 110, y: 220 }, 1);
    expect(place).toEqual({ x: -90, y: -180, scale: 2 });
  });

  it('neither vanishes nor grows without end', () => {
    const at = { x: 0, y: 0 };
    expect(zoomed({ x: 0, y: 0, scale: 1 }, 0.0001, at, 4).scale).toBe(0.5);
    expect(zoomed({ x: 0, y: 0, scale: 1 }, 10_000, at, 4).scale).toBe(24);
  });

  it('moves by as much as it is dragged', () => {
    expect(moved({ x: 1, y: 2, scale: 3 }, 10, -5)).toEqual({ x: 11, y: -3, scale: 3 });
  });
});
