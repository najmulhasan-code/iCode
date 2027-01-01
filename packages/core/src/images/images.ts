import { createHash } from 'node:crypto';
import { type GivenImage, type ImageRef, MAX_IMAGE_SIDE, readImageHead } from '@icode/protocol';
import type { ChatMessage } from '../providers/model.js';

/** The image some bytes are, or nothing when they are none that is taken. */
export function imageOf(bytes: Uint8Array): ImageRef | undefined {
  const head = readImageHead(bytes);
  return head === undefined
    ? undefined
    : { id: createHash('sha256').update(bytes).digest('hex'), ...head, size: bytes.length };
}

/** How many pixels of an image count as one token, and the most tokens an image counts. */
const PIXELS_PER_TOKEN = 750;
const MAX_IMAGE_TOKENS = 5000;
/** As where the room of a conversation is worked out. */
const BYTES_PER_TOKEN = 3;

/**
 * What images count where the size of a conversation is guessed: the bytes of a
 * text that takes about as many tokens. Providers count an image by its width and
 * height, each in its own way and up to a most. Its own bytes say nothing of it.
 */
export function weightOf(images: readonly ImageRef[] | undefined): number {
  return (images ?? []).reduce(
    (sum, { width, height }) =>
      sum +
      BYTES_PER_TOKEN * Math.min(MAX_IMAGE_TOKENS, Math.ceil((width * height) / PIXELS_PER_TOKEN)),
    0,
  );
}

/** The images in some messages, in order, each once. */
export function imagesIn(messages: readonly ChatMessage[]): readonly ImageRef[] {
  const found = messages
    .flatMap(({ parts }) => parts)
    .flatMap((part) =>
      part.kind === 'text'
        ? (part.images ?? [])
        : part.kind === 'tool-result'
          ? (part.result.images ?? [])
          : [],
    );
  return [...new Map(found.map((image) => [image.id, image])).values()];
}

/**
 * The bytes of the images of one conversation. Those it was given are held.
 * Those of a chat that was opened again are read when they are needed.
 */
export class ConversationImages {
  /** As base64, the form every provider and every client takes. */
  readonly #held = new Map<string, string>();
  /** The images each model took in this conversation. */
  readonly #accepted = new Map<string, Set<string>>();
  /** Reads an image that was saved with the chat. Set once there is a chat. */
  read: ((id: string) => Promise<Uint8Array | undefined>) | undefined;

  /** Takes an image, when the bytes are one. */
  add(bytes: Uint8Array): ImageRef | undefined {
    const image = imageOf(bytes);
    if (image !== undefined) {
      this.#held.set(image.id, Buffer.from(bytes).toString('base64'));
    }
    return image;
  }

  /** Takes the images of a message, or says what is wrong with one. */
  take(given: readonly GivenImage[]): readonly ImageRef[] | string {
    const images: ImageRef[] = [];
    for (const { data } of given) {
      const image = this.add(Buffer.from(data, 'base64'));
      if (image === undefined) {
        return 'an image of the message is no PNG, JPEG, GIF or WebP';
      }
      if (Math.max(image.width, image.height) > MAX_IMAGE_SIDE) {
        return `an image of the message has a side longer than ${String(MAX_IMAGE_SIDE)} pixels`;
      }
      images.push(image);
    }
    return images;
  }

  /** Reads those of the images that are not held, where they are saved. */
  async load(images: readonly Pick<ImageRef, 'id'>[]): Promise<void> {
    for (const { id } of images) {
      const bytes = this.#held.has(id) ? undefined : await this.read?.(id);
      if (bytes !== undefined) {
        this.#held.set(id, Buffer.from(bytes).toString('base64'));
      }
    }
  }

  /** The bytes as base64, when they are held. */
  dataOf(id: string): string | undefined {
    return this.#held.get(id);
  }

  acceptedBy(model: string): Set<string> {
    const accepted = this.#accepted.get(model) ?? new Set();
    this.#accepted.set(model, accepted);
    return accepted;
  }
}
