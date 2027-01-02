import type { StopReason } from '@icode/protocol';

/** A length of time as a running timer shows it: 14s, 1m 5s, 1h 2m. Seconds are never rounded up. */
export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) {
    return `${String(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${String(minutes)}m ${String(seconds % 60)}s`;
  }
  return `${String(Math.floor(minutes / 60))}h ${String(minutes % 60)}m`;
}

/** How long one thing goes on before its time is shown: what ends sooner needs none. */
export const CLOCK_AFTER_MS = 10_000;

/**
 * Why a reply is not whole, in a short sentence, when it did not end by
 * itself. One that the person stopped needs none: the status says that. These
 * are words of the page and never speak as the model.
 */
export function cutShort(stopReason: StopReason | undefined): string | undefined {
  switch (stopReason) {
    case 'max_tokens':
      return 'This reply reached its length limit.';
    case 'limit':
      return "This reply reached one of iCode's own limits.";
    case 'refusal':
      return 'The model declined to answer this.';
    default:
      return undefined;
  }
}

/**
 * Whether a key press stops the reply being written: a fresh press of Escape
 * while a reply is being written. A key that is held down repeats, and its
 * repeats do nothing here: the press that closed the chat list or the
 * meter's details must not go on to stop the reply. A key that finishes a
 * composed character, or that something else on the page has taken, is left
 * alone too.
 */
export function stopsReply(
  event: {
    readonly key: string;
    readonly repeat: boolean;
    readonly isComposing: boolean;
    readonly defaultPrevented: boolean;
  },
  working: boolean,
): boolean {
  return (
    working &&
    event.key === 'Escape' &&
    !event.repeat &&
    !event.isComposing &&
    !event.defaultPrevented
  );
}

/**
 * Whether the composer takes the cursor when a reply has ended: only when
 * nothing else holds it. `active` is the element with the focus, `page` the
 * element that has it when nothing does, `composer` the text box itself.
 */
export function composerTakesFocus(active: unknown, page: unknown, composer: unknown): boolean {
  return active === null || active === page || active === composer;
}

/**
 * Places the cursor at once when the page has the focus, and else when the
 * person comes to the page, unless they put it on something there. Gives what
 * calls this off.
 */
export function onceHere(place: () => void): () => void {
  if (document.hasFocus()) {
    place();
    return () => undefined;
  }
  const came = (): void => {
    if (document.activeElement === document.body) {
      place();
    }
  };
  window.addEventListener('focus', came, { once: true });
  return () => {
    window.removeEventListener('focus', came);
  };
}

/**
 * What a key press in the text box does. A fresh press of Enter sends the
 * message. The repeats of a held Enter do nothing at all: a key held on
 * another control, such as Stop, must not send what is typed once the cursor
 * arrives here. Shift with Enter, a key that finishes a composed character,
 * and every other key are left to the text box.
 */
export function enterKey(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
}): 'send' | 'nothing' | 'other' {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) {
    return 'other';
  }
  return event.repeat ? 'nothing' : 'send';
}
