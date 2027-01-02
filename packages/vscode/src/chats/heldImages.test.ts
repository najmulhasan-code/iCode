import { MAX_IMAGE_BYTES } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { HeldImages } from './heldImages';

/** The start of a PNG, and zeros up to a size. */
function png(width: number, size = 40): string {
  const bytes = Buffer.alloc(size);
  bytes.write('89504e470d0a1a0a', 'hex');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(10, 20);
  return bytes.toString('base64');
}

describe('the images a window holds', () => {
  it('are only images, and none is larger than may be sent', () => {
    const images = new HeldImages();
    expect(images.add(png(5))).toMatchObject({ type: 'image/png', width: 5, height: 10, size: 40 });
    for (const data of [undefined, 7, '', 'bm8=', png(5, MAX_IMAGE_BYTES + 3)]) {
      expect(images.add(data)).toBeUndefined();
    }
  });

  it('let go of those used longest ago when there are too many', () => {
    const images = new HeldImages();
    const add = (width: number) => images.add(png(width, MAX_IMAGE_BYTES - 1024))?.id ?? '';
    const [first = '', second = '', ...others] = Array.from({ length: 18 }, (_, at) => add(at + 1));
    images.keep(first, images.dataOf(first) ?? '');
    add(19);
    expect(images.dataOf(second)).toBeUndefined();
    expect([first, ...others].every((id) => images.dataOf(id) !== undefined)).toBe(true);
  });
});
