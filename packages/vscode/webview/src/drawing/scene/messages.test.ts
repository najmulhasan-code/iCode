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

  it.each([
    ['nothing', undefined],
    ['a message of the extension', { type: 'submit', text: 'hello' }],
    ['a kind with markup in it', { type: 'mistake', mistake: { kind: '<b>', text: '' } }],
    ['too few pixels', { type: 'picture', still: { ...still, width: 3 } }],
    ['a size without end', { type: 'picture', still: { ...still, height: Infinity } }],
    ['a view that is no place', { type: 'picture', still: { ...still, view: [NaN] } }],
  ])('leaves out %s', (_what, value) => {
    expect(readSaid(value)).toBeUndefined();
  });
});
