import { isAmount } from '../changes/shownChanges';

// The messages of a chat that wait, as the page shows them, and how many and
// how long they may be. This file has no dependency on Node or on VS Code: the page, which runs
// in a browser, uses it as the extension does.

/** A message the person sent while a reply is written, for as long as it waits. */
export interface SentNote {
  readonly key: number;
  readonly text: string;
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

/** The most messages that wait in one chat. */
export const MAX_WAITING = 20;

/**
 * Why a message cannot be sent, in words, when it cannot: it is too long, or
 * too much waits already. What waits can become one message, so all of it
 * together is no longer than one may be.
 */
export function whyNotSent(
  text: string,
  waiting: readonly { readonly text: string }[],
): string | undefined {
  if (text.length > MAX_MESSAGE_CHARS) {
    return 'This message is too long to send. Make it shorter.';
  }
  if (waiting.length >= MAX_WAITING) {
    return `${String(MAX_WAITING)} messages are already waiting. Send this one after iCode has read some of them.`;
  }
  const together = wordsOf([...waiting, { text }]).length;
  return waiting.length > 0 && together > MAX_MESSAGE_CHARS
    ? 'The messages that wait are too long together with this one. Send it when they are read.'
    : undefined;
}

/** The words of several messages as one text. */
export function wordsOf(items: readonly { readonly text: string }[]): string {
  return items.map(({ text }) => text).join('\n\n');
}

/** The text of a message that goes back to the person, by the number of that message. */
export interface ReturnedText {
  readonly key: number;
  readonly text: string;
}

/** Whether a value from the extension is a list of the messages that wait. */
export function isWaitingNote(value: unknown): value is WaitingNote {
  const { items, taken } = (value ?? {}) as Record<string, unknown>;
  return (
    isAmount(taken) &&
    Array.isArray(items) &&
    items.every((item: unknown) => {
      const { key, text, state, late } = (item ?? {}) as Record<string, unknown>;
      return (
        isAmount(key) &&
        typeof text === 'string' &&
        (state === 'unread' || state === 'next') &&
        (late === undefined || late === true)
      );
    })
  );
}
