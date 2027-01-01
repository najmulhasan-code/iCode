import {
  type GivenImage,
  type ImageRef,
  MAX_IMAGE_BYTES,
  bytesInBase64,
  readImageHead,
} from '@icode/protocol';
import { createHash } from 'node:crypto';
import { ChatError } from './chatErrors';
import type { Said } from './shownWaiting';

const GONE = 'An image of this message is no longer there. Add it again.';

/** As much as eight messages full of images. */
const MOST_BYTES = 64 * 1024 * 1024;

/**
 * The bytes of the images the person added in this window. The page sends each
 * once, when it is added. From then on everything names it only, so that what is
 * unsent, what waits and what is shown stay small.
 */
export class HeldImages {
  /** As base64, the one used longest ago first. */
  readonly #held = new Map<string, string>();

  /** Takes an image from a page. What is none is not taken: the page is not trusted. */
  add(data: unknown): ImageRef | undefined {
    if (typeof data !== 'string' || bytesInBase64(data) > MAX_IMAGE_BYTES) {
      return undefined;
    }
    const bytes = Buffer.from(data, 'base64');
    const head = readImageHead(bytes);
    if (head === undefined) {
      return undefined;
    }
    const id = createHash('sha256').update(bytes).digest('hex');
    this.keep(id, data);
    return { id, ...head, size: bytes.length };
  }

  /** Keeps an image, and lets go of those used longest ago when it is too much. */
  keep(id: string, data: string): void {
    this.#held.delete(id);
    this.#held.set(id, data);
    let bytes = [...this.#held.values()].reduce((sum, one) => sum + bytesInBase64(one), 0);
    for (const [oldest, one] of this.#held) {
      if (bytes <= MOST_BYTES) {
        break;
      }
      this.#held.delete(oldest);
      bytes -= bytesInBase64(one);
    }
  }

  dataOf(id: string): string | undefined {
    return this.#held.get(id);
  }

  /** Why a message cannot go with its images, in words, when it cannot. */
  whyNotGiven({ images }: Said): string | undefined {
    return (images ?? []).every(({ id }) => this.#held.has(id)) ? undefined : GONE;
  }

  /**
   * The images of a message as the engine takes them.
   *
   * @throws ChatError when one is no longer held.
   */
  given({ images }: Said): readonly GivenImage[] {
    return (images ?? []).map(({ id }) => {
      const data = this.dataOf(id);
      if (data === undefined) {
        throw new ChatError(GONE);
      }
      this.keep(id, data);
      return { data };
    });
  }
}
