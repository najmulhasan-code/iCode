import { isCount, isRecord } from './valueChecks.js';

// Images in messages. An image is known by the hash of its bytes, and only that
// name stands in what is shown and saved. The bytes travel once with the message,
// and again when a client asks for them.

/** The kinds of image that are taken. What an image is, its first bytes say. */
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

export const MAX_IMAGES = 10;
/** As base64 this stays below the 5 MB that providers take for one image. */
export const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
/** All images of one message. As base64 they fit in a line of the protocol, with room for the text. */
export const MAX_MESSAGE_IMAGE_BYTES = 8 * 1024 * 1024;
/** In pixels. Providers refuse an image with a longer side. */
export const MAX_IMAGE_SIDE = 8000;

export interface ImageHead {
  readonly type: ImageType;
  readonly width: number;
  readonly height: number;
}

/** An image by its name, with what is needed to keep its place and to count it. */
export interface ImageRef extends ImageHead {
  /** The SHA-256 of its bytes, in hexadecimal. */
  readonly id: string;
  /** In bytes. */
  readonly size: number;
}

/** An image as a client sends it with a message. */
export interface GivenImage {
  /** Its bytes, as base64. */
  readonly data: string;
}

/**
 * Request: the bytes of an image of a conversation, by its id. They are asked
 * for when the image is shown, so that opening a chat does not wait for them.
 */
export const CHAT_IMAGE_METHOD = 'chat/image';

export interface ChatImageParams {
  readonly conversationId: string;
  readonly image: string;
}

export interface ChatImageResult {
  /** The bytes as base64. Left out when they are no longer there, or not as they were. */
  readonly data?: string;
}

export function isImageId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function isImageRef(value: unknown): value is ImageRef {
  return (
    isRecord(value) &&
    isImageId(value.id) &&
    IMAGE_TYPES.includes(value.type as ImageType) &&
    isCount(value.width) &&
    value.width > 0 &&
    isCount(value.height) &&
    value.height > 0 &&
    isCount(value.size) &&
    value.size > 0
  );
}

/** Whether a value is the images of a message, which names at least one. */
export function isImageRefs(value: unknown): value is readonly ImageRef[] {
  return Array.isArray(value) && value.length > 0 && value.every(isImageRef);
}

/** How many bytes a base64 text stands for. */
export function bytesInBase64(data: string): number {
  return Math.floor((data.replace(/=+$/, '').length * 3) / 4);
}

/** Whether a value is the images a client sends. What they are is checked where they are decoded. */
export function isGivenImages(value: unknown): value is readonly GivenImage[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_IMAGES &&
    value.every(
      (image: unknown) =>
        isRecord(image) &&
        typeof image.data === 'string' &&
        image.data !== '' &&
        bytesInBase64(image.data) <= MAX_IMAGE_BYTES,
    ) &&
    value.reduce((sum: number, { data }: GivenImage) => sum + bytesInBase64(data), 0) <=
      MAX_MESSAGE_IMAGE_BYTES
  );
}

export function isChatImageParams(value: unknown): value is ChatImageParams {
  return isRecord(value) && typeof value.conversationId === 'string' && isImageId(value.image);
}

export function isChatImageResult(value: unknown): value is ChatImageResult {
  return isRecord(value) && (value.data === undefined || typeof value.data === 'string');
}

const textAt = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

/** The size in a JPEG: that of its first frame, which stands after any number of other segments. */
function jpegSize(view: DataView): readonly [number, number] | undefined {
  let at = 2;
  while (at + 9 <= view.byteLength) {
    if (view.getUint8(at) !== 0xff) {
      return undefined;
    }
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // A frame is any of C0 to CF but the three that hold tables or an extension.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return [view.getUint16(at + 7), view.getUint16(at + 5)];
    }
    at += 2 + view.getUint16(at + 2);
  }
  return undefined;
}

function webpSize(bytes: Uint8Array, view: DataView): readonly [number, number] | undefined {
  const three = (at: number): number => view.getUint16(at, true) + view.getUint8(at + 2) * 65536;
  switch (textAt(bytes, 12, 4)) {
    case 'VP8X':
      return [three(24) + 1, three(27) + 1];
    case 'VP8 ':
      return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
    case 'VP8L': {
      const bits = view.getUint32(21, true);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    default:
      return undefined;
  }
}

/**
 * What an image is, read from its first bytes: its kind, and its width and height
 * in pixels. Nothing when it is none of the kinds that are taken.
 */
export function readImageHead(bytes: Uint8Array): ImageHead | undefined {
  // Shorter than the smallest image, so that every read below is inside.
  if (bytes.length < 30) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let type: ImageType;
  let size: readonly [number, number] | undefined;
  if (view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    type = 'image/png';
    size = [view.getUint32(16), view.getUint32(20)];
  } else if (view.getUint16(0) === 0xffd8 && view.getUint8(2) === 0xff) {
    type = 'image/jpeg';
    size = jpegSize(view);
  } else if (/^GIF8[79]a$/.test(textAt(bytes, 0, 6))) {
    type = 'image/gif';
    size = [view.getUint16(6, true), view.getUint16(8, true)];
  } else if (textAt(bytes, 0, 4) === 'RIFF' && textAt(bytes, 8, 4) === 'WEBP') {
    type = 'image/webp';
    size = webpSize(bytes, view);
  } else {
    return undefined;
  }
  const [width, height] = size ?? [0, 0];
  return width > 0 && height > 0 ? { type, width, height } : undefined;
}
