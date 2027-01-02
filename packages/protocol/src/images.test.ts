import { describe, expect, it } from 'vitest';
import { isChatSendParams } from './chat.js';
import {
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
  isImageRef,
  readImageHead,
} from './images.js';

const bytes = (...parts: (string | readonly number[])[]): Uint8Array => {
  const made = parts.flatMap((part) =>
    typeof part === 'string' ? Array.from(part, (letter) => letter.charCodeAt(0)) : part,
  );
  return Uint8Array.from([...made, ...Array.from({ length: 40 }, () => 0)]);
};

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG = bytes(PNG_START, [0, 0, 0, 13], 'IHDR', [0, 0, 3, 32], [0, 0, 2, 88]);

describe('what an image is', () => {
  it.each([
    ['a PNG', PNG, 'image/png'],
    ['a GIF', bytes('GIF89a', [0x20, 3, 0x58, 2]), 'image/gif'],
    [
      'a JPEG, whose size stands after its other segments',
      bytes(
        [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1],
        [0xff, 0xc4, 0, 3, 9],
        [0xff, 0xc2, 0, 17, 8, 2, 88, 3, 32],
      ),
      'image/jpeg',
    ],
    [
      'a WebP with loss',
      bytes(
        'RIFF',
        [0, 0, 0, 0],
        'WEBPVP8 ',
        [0, 0, 0, 0, 0, 0, 0, 0x9d, 1, 0x2a, 0x20, 3, 0x58, 2],
      ),
      'image/webp',
    ],
    [
      'a WebP without loss',
      bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8L', [0, 0, 0, 0, 0x2f, 0x1f, 0xc3, 0x95, 0]),
      'image/webp',
    ],
    [
      'a WebP with more in it',
      bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X', [0, 0, 0, 0, 0, 0, 0, 0, 0x1f, 3, 0, 0x57, 2, 0]),
      'image/webp',
    ],
  ])('is read from the first bytes of %s', (_, given, type) => {
    expect(readImageHead(given)).toEqual({ type, width: 800, height: 600 });
  });

  it.each([
    ['a drawing in SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="6">')],
    ['a text', bytes('a file with the name of a picture')],
    ['a PNG without a size', bytes(PNG_START)],
    [
      'a JPEG that ends before its size',
      Uint8Array.from([0xff, 0xd8, ...Array<number>(40).fill(0xff)]),
    ],
    ['almost nothing', Uint8Array.from([0xff, 0xd8])],
  ])('is not said of %s', (_, given) => {
    expect(readImageHead(given)).toBeUndefined();
  });
});

describe('a message with images', () => {
  const sent = (images: unknown, text = '') =>
    isChatSendParams({ conversationId: 'c', text, images });
  const image = (size: number) => ({ data: 'A'.repeat(Math.ceil((size * 4) / 3)) });

  it('needs no words, and without images it does', () => {
    expect(sent([image(10)])).toBe(true);
    expect(sent([])).toBe(false);
    expect(sent([], 'look')).toBe(true);
    expect(sent(undefined)).toBe(false);
  });

  it('is refused with too many images, or images too large alone or together', () => {
    expect(sent(Array.from({ length: MAX_IMAGES + 1 }, () => image(10)))).toBe(false);
    expect(sent([image(MAX_IMAGE_BYTES + 3)])).toBe(false);
    const third = Math.floor(MAX_MESSAGE_IMAGE_BYTES / 3);
    expect(sent([image(third), image(third), image(third)])).toBe(true);
    expect(sent([image(third), image(third), image(third), image(10)])).toBe(false);
    expect(sent([{ data: 5 }])).toBe(false);
  });

  it('is known by a name that no path can be', () => {
    const ref = { id: 'a'.repeat(64), type: 'image/png', width: 1, height: 1, size: 9 };
    expect(isImageRef(ref)).toBe(true);
    expect(isImageRef({ ...ref, id: `../${'a'.repeat(61)}` })).toBe(false);
    expect(isImageRef({ ...ref, type: 'image/svg+xml' })).toBe(false);
  });
});
