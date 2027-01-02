import { type ImageHead, type ImageRef, MAX_IMAGE_BYTES, readImageHead } from '@icode/protocol';

// Makes a file the person added into an image that can go to the model.

/**
 * The longest side an image goes with, in pixels. Larger ones are made smaller
 * by the providers anyway, and some refuse them once a request has many images.
 */
const MOST_SIDE = 2000;

/** What is not even read: no photo or screenshot is as large. */
const MOST_FILE_BYTES = 100 * 1024 * 1024;
const MOST_PIXELS = 120_000_000;

export const NO_IMAGE = 'Only PNG, JPEG, GIF and WebP images can be added.';
const TOO_LARGE = 'This image is too large.';

/** An image of the message box: its name, and its bytes as base64. */
export interface TakenImage {
  readonly image: ImageRef;
  readonly data: string;
}

/** Why something was not taken, in words the person can read. */
export class NotTaken extends Error {}

/**
 * Reads an image as it goes to the model. What is there already is kept byte
 * for byte, unless it is too large or lies on its side.
 *
 * @throws NotTaken
 */
export async function takeImage(file: Blob): Promise<TakenImage> {
  if (file.size > MOST_FILE_BYTES) {
    throw new NotTaken(TOO_LARGE);
  }
  // A folder that was dropped cannot be read.
  const bytes = await file.arrayBuffer().catch(() => new ArrayBuffer(0));
  const head = readImageHead(new Uint8Array(bytes));
  if (head === undefined) {
    throw new NotTaken(NO_IMAGE);
  }
  if (head.width * head.height > MOST_PIXELS) {
    throw new NotTaken(TOO_LARGE);
  }
  const drawn = await createImageBitmap(new Blob([bytes], { type: head.type })).catch(() => {
    throw new NotTaken('This image is damaged and could not be read.');
  });
  try {
    const fits =
      Math.max(head.width, head.height) <= MOST_SIDE &&
      bytes.byteLength <= MAX_IMAGE_BYTES &&
      // A camera can write down that a photo is to be turned. Not every reader turns it.
      drawn.width === head.width;
    return await named(fits ? bytes : await redrawn(drawn), fits ? head : undefined);
  } finally {
    drawn.close();
  }
}

async function named(bytes: ArrayBuffer, known?: ImageHead): Promise<TakenImage> {
  const head = known ?? readImageHead(new Uint8Array(bytes));
  if (head === undefined) {
    throw new NotTaken(TOO_LARGE);
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const id = [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return { image: { id, ...head, size: bytes.byteLength }, data: await base64Of(bytes) };
}

/** The image as large as it may be. PNG keeps letters sharp, and JPEG is there for photos, which PNG makes too large. */
async function redrawn(image: ImageBitmap): Promise<ArrayBuffer> {
  const scale = Math.min(1, MOST_SIDE / Math.max(image.width, image.height));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(image.width * scale)),
    Math.max(1, Math.round(image.height * scale)),
  );
  const pen = canvas.getContext('2d');
  if (pen === null) {
    throw new NotTaken(TOO_LARGE);
  }
  pen.imageSmoothingQuality = 'high';
  pen.drawImage(image, 0, 0, canvas.width, canvas.height);
  const sharp = await canvas.convertToBlob({ type: 'image/png' });
  if (sharp.size <= MAX_IMAGE_BYTES) {
    return sharp.arrayBuffer();
  }
  // JPEG has no clear parts: they would turn black.
  pen.globalCompositeOperation = 'destination-over';
  pen.fillStyle = '#ffffff';
  pen.fillRect(0, 0, canvas.width, canvas.height);
  for (const quality of [0.9, 0.7]) {
    const photo = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    if (photo.size <= MAX_IMAGE_BYTES) {
      return photo.arrayBuffer();
    }
  }
  throw new NotTaken(TOO_LARGE);
}

/** By the browser's own reader, which does not hold up the page for a large one. */
function base64Of(bytes: ArrayBuffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const address = reader.result as string;
      resolve(address.slice(address.indexOf(',') + 1));
    };
    reader.onerror = () => {
      reject(new NotTaken('This image could not be read.'));
    };
    reader.readAsDataURL(new Blob([bytes]));
  });
}

/**
 * The files of something pasted. Words win where there are both:
 * a table copied from another program comes with an image of itself. Only the name
 * of a file, which some systems give as words beside it, does not count as such.
 */
export function filesPasted(data: DataTransfer): readonly File[] {
  const files = [...data.files];
  const names = files.map(({ name }) => name);
  const words = data
    .getData('text/plain')
    .split(/\r?\n/)
    .filter((line) => line !== '');
  return words.every((line) => names.some((name) => name !== '' && line.endsWith(name)))
    ? files
    : [];
}
