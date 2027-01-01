import { describe, expect, it } from 'vitest';
import { readSaid } from './messages';

const still = { width: 2, height: 1, pixels: new ArrayBuffer(8), view: [1, 2, 3, 0, 0, 0, 1] };

describe('what comes out of the frame of a scene', () => {
  it('takes a mistake with its line, and cuts a long text', () => {
    const mistake = { kind: 'TypeError', text: 'x'.repeat(5_000), line: 3 };
    expect(readSaid({ type: 'mistake', mistake })).toEqual({
      type: 'mistake',
      mistake: { ...mistake, text: 'x'.repeat(300) },
    });
  });

  it('takes a picture whose pixels fit its size', () => {
    expect(readSaid({ type: 'picture', still })).toEqual({ type: 'picture', still });
  });

  it('takes a PNG of a size that can be shown, and nothing else as a file', () => {
    const png = new ArrayBuffer(24);
    const words = new DataView(png);
    [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, 800, 600].forEach((word, at) => {
      words.setUint32(at * 4, word);
    });
    expect(readSaid({ type: 'saved', png })).toEqual({ type: 'saved', png });
    words.setUint32(16, 100_000);
    expect(readSaid({ type: 'saved', png })).toBeUndefined();
    expect(readSaid({ type: 'saved', png: new ArrayBuffer(24) })).toBeUndefined();
  });

  it.each([
    ['nothing', undefined],
    ['a message of the extension', { type: 'submit', text: 'hello' }],
    ['a kind with markup in it', { type: 'mistake', mistake: { kind: '<b>', text: '' } }],
    ['too few pixels', { type: 'picture', still: { ...still, width: 3 } }],
    ['a size without end', { type: 'picture', still: { ...still, height: Infinity } }],
    ['a pointer that is neither over it nor not', { type: 'over', over: 'yes' }],
    ['a view that is no place', { type: 'picture', still: { ...still, view: [NaN] } }],
  ])('leaves out %s', (_what, value) => {
    expect(readSaid(value)).toBeUndefined();
  });
});
