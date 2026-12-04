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

/** A measured time in a sentence. Under a second it is said in words, since "0s" reads as nothing. */
function spell(elapsedMs: number): string {
  return elapsedMs < 1000 ? 'less than 1s' : formatElapsed(elapsedMs);
}

/** Words for a reply that ended in another way than finishing, when no time is known. */
const NOTE_WITHOUT_TIME: Partial<Record<StopReason, string>> = {
  cancelled: 'Stopped.',
  limit: 'Stopped at a limit.',
  max_tokens: 'The reply reached the length limit.',
  refusal: 'The model declined this request.',
};

/**
 * The quiet line under a reply. It says how the reply ended and how long it
 * took, and only a reply that finished is said to have worked.
 */
export function endNote(
  stopReason: StopReason | undefined,
  elapsedMs: number | undefined,
): string | undefined {
  if (stopReason === undefined) {
    return undefined;
  }
  if (elapsedMs === undefined) {
    return NOTE_WITHOUT_TIME[stopReason];
  }
  const time = spell(elapsedMs);
  switch (stopReason) {
    case 'end':
      return `Worked for ${time}`;
    case 'cancelled':
      return `Stopped after ${time}`;
    case 'max_tokens':
      return `Reached the length limit after ${time}`;
    case 'refusal':
      return `Declined by the model after ${time}`;
    case 'limit':
      return `Stopped at a limit after ${time}`;
  }
}

/** The line that stands for a stretch of thinking that has ended. */
export function thoughtNote(elapsedMs: number): string {
  return `Thought for ${spell(elapsedMs)}`;
}

/** The longest headline the working line shows. */
const HEADLINE_LENGTH = 48;

/**
 * A few words of what the model is thinking about, from the summary so far:
 * the start of its latest sentence, cut at a word. The words are the model's
 * own prose and are shown as such, after "Thinking:", never as a title. A
 * sentence that has only just begun says nothing yet, so the one before it
 * stays. Nothing is returned while there is nothing worth showing.
 */
export function headline(summary: string): string | undefined {
  // A word that is still arriving is left out, so the line changes word by
  // word and never letter by letter.
  const whole = /[\s.!?:,;]$/.test(summary) ? summary : summary.replace(/\S+$/, '');
  const sentences = whole
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?:])\s+/)
    .filter((sentence) => sentence !== '');
  const latest = sentences.at(-1);
  if (latest === undefined) {
    return undefined;
  }
  const chosen = latest.length < 12 && sentences.length > 1 ? sentences.at(-2) : latest;
  // A word or two that grows letter by letter only flickers.
  if (chosen === undefined || chosen.length < 12) {
    return undefined;
  }
  if (chosen.length <= HEADLINE_LENGTH) {
    return chosen.replace(/[.:]$/, '');
  }
  const cut = chosen.slice(0, HEADLINE_LENGTH);
  const atWord = cut.lastIndexOf(' ');
  return `${(atWord > 20 ? cut.slice(0, atWord) : cut).replace(/[,;:]$/, '')}…`;
}

/** The quiet line under a failure, when its time is known. */
export function failureNote(elapsedMs: number | undefined): string | undefined {
  return elapsedMs === undefined ? undefined : `Failed after ${spell(elapsedMs)}`;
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
