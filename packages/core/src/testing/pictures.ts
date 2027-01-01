import type { ImageRef } from '@icode/protocol';
import { imageOf } from '../images/images.js';

/**
 * The bytes of a PNG as far as they are read here: its first bytes, its width and
 * its height, and then a text, which tells two pictures of one size apart.
 */
export function picture(name: string, width = 800, height = 600): Buffer {
  const head = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const size = Buffer.alloc(8);
  size.writeUInt32BE(width, 0);
  size.writeUInt32BE(height, 4);
  return Buffer.concat([head, size, Buffer.from(name.padEnd(16, '.'))]);
}

/** The same picture, as a message names it. */
export function pictureRef(name: string): ImageRef {
  const image = imageOf(picture(name));
  if (image === undefined) {
    throw new Error('the picture of a test is no image');
  }
  return image;
}
