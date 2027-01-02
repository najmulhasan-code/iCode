import { type ImageRef, MAX_IMAGES, MAX_MESSAGE_IMAGE_BYTES, isImageRefs } from '@icode/protocol';
import { isAmount } from '../changes/shownChanges';

// The messages of a chat that wait, as the page shows them, and the most and
// the longest that may wait. This file has no dependency on Node or on VS
// Code, since the page, which runs in a browser, uses it too.

/**
 * What a person says in one message: words, images, or both. The images are only
 * named here. Left out, there are none.
 */
export interface Said {
  readonly text: string;
  readonly images?: readonly ImageRef[];
}

/** What is said with these words and images. */
export function said(text: string, images: readonly ImageRef[] | undefined): Said {
  return images === undefined || images.length === 0 ? { text } : { text, images };
}

export function isNothing({ text, images }: Said): boolean {
  return text.trim() === '' && images === undefined;
}

/** The words of a message where they stand for it as a name, and others where it has images alone. */
export function nameOf({ text }: Said): string {
  return text.trim() === '' ? 'Image' : text;
}

/** What several messages say as one: their words apart from each other, and all their images. */
export function allOf(items: readonly Said[]): Said {
  const words = items.map(({ text }) => text).filter((text) => text !== '');
  return said(
    words.join('\n\n'),
    items.flatMap(({ images }) => images ?? []),
  );
}

/** What comes back from a request goes before what the message box already holds. */
export function joinDraft(back: Said, draft: Said): Said {
  const text =
    back.text === '' || draft.text === '' ? back.text + draft.text : `${back.text}\n${draft.text}`;
  return said(text, [...(back.images ?? []), ...(draft.images ?? [])]);
}

/** A message the person sent while a reply is written, for as long as it waits. */
export interface SentNote extends Said {
  readonly key: number;
  /** The model has not read it yet, or keeps it as a job of its own for after this reply. */
  readonly state: 'unread' | 'next';
  /** The person asked for it back when the model had read it already. */
  readonly late?: true;
}

/** The messages of a chat that wait, in the order they are shown. */
export interface WaitingNote {
  readonly items: readonly SentNote[];
  /** The highest number of a message of this chat that has arrived: one up to it that is not here waits no longer. */
  readonly taken: number;
}

/**
 * The most characters of one message. As text on the line to the engine it
 * can grow to six times that, which still fits into one line there.
 */
export const MAX_MESSAGE_CHARS = 2_000_000;

export const MAX_WAITING = 20;

/** Why no more images fit in one message, in words, when they do not. */
export function whyTooMany(images: readonly { readonly size: number }[]): string | undefined {
  if (images.length > MAX_IMAGES) {
    return `A message takes at most ${String(MAX_IMAGES)} images.`;
  }
  return images.reduce((sum, { size }) => sum + size, 0) > MAX_MESSAGE_IMAGE_BYTES
    ? 'The images are too large together for one message.'
    : undefined;
}

/**
 * Why a message cannot be sent, in words, when it cannot: it is too long, it
 * holds too many images, or too much waits already. What waits can become one
 * message, so all of it together is no more than one may be.
 */
export function whyNotSent(message: Said, waiting: readonly Said[]): string | undefined {
  if (message.text.length > MAX_MESSAGE_CHARS) {
    return 'This message is too long to send. Make it shorter.';
  }
  const tooMany = whyTooMany(message.images ?? []);
  if (tooMany !== undefined) {
    return `${tooMany} Take one away.`;
  }
  if (waiting.length >= MAX_WAITING) {
    return `${String(MAX_WAITING)} messages are already waiting. Send this one after iCode has read some of them.`;
  }
  const { text, images } = allOf([...waiting, message]);
  if (waiting.length === 0) {
    return undefined;
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    return 'The messages that wait are too long together with this one. Send it when they are read.';
  }
  return whyTooMany(images ?? []) === undefined
    ? undefined
    : 'The messages that wait have too many images together with this one. Send it when they are read.';
}

/** What a message said that goes back to the person, by the number of that message. */
export interface ReturnedText extends Said {
  readonly key: number;
}

export function isWaitingNote(value: unknown): value is WaitingNote {
  const { items, taken } = (value ?? {}) as Record<string, unknown>;
  return (
    isAmount(taken) &&
    Array.isArray(items) &&
    items.every((item: unknown) => {
      const { key, text, images, state, late } = (item ?? {}) as Record<string, unknown>;
      return (
        isAmount(key) &&
        typeof text === 'string' &&
        (images === undefined || isImageRefs(images)) &&
        (state === 'unread' || state === 'next') &&
        (late === undefined || late === true)
      );
    })
  );
}
