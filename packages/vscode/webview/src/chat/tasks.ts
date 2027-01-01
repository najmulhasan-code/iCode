import type { ReplyPart } from '../../../src/chats/replyParts';
import type { ChatEntry } from '../../../src/panelProtocol';
import type { PendingThinking } from '../store';

/** The reply that is being written, drawn in the place its entry will take. */
export interface LiveReply {
  readonly kind: 'live';
  readonly text: string;
  readonly parts: readonly ReplyPart[];
  readonly thinking: readonly PendingThinking[];
  readonly startedAt: number;
}

export type Shown = ChatEntry | LiveReply;

/** One message of the person and all that came of it. */
export interface Task {
  /** The place of its first entry in the conversation, which names it. */
  readonly first: number;
  readonly entries: readonly Shown[];
}

/**
 * The conversation as tasks. Each begins with a message of the person. A
 * failure that comes after a reply that ended, or after a note on one that
 * was saved, as when a message could not be sent, is one of its own: it is no
 * part of the work before it.
 */
export function tasksOf(shown: readonly Shown[]): readonly Task[] {
  const tasks: { first: number; entries: Shown[] }[] = [];
  shown.forEach((entry, index) => {
    const task = tasks.at(-1);
    const before = task?.entries.at(-1);
    const apart =
      entry.kind === 'error' &&
      (before?.kind === 'error' ||
        before?.kind === 'notice' ||
        (before?.kind === 'reply' && before.stopReason !== undefined));
    if (task === undefined || entry.kind === 'user' || apart) {
      tasks.push({ first: index, entries: [entry] });
    } else {
      task.entries.push(entry);
    }
  });
  return tasks;
}

/**
 * The place of the newest task that the person began. A failure after it, as
 * when a message could not be sent, is no reason to fold what was just done.
 */
export function newestOf(tasks: readonly Task[]): number {
  return tasks.findLastIndex(({ entries: [first] }) => first?.kind !== 'error');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The day of a moment as people say it, seen from now. Both are read on the clock of this computer. */
export function dayWords(at: number, now: number): string {
  const midnight = (time: number): number => new Date(time).setHours(0, 0, 0, 0);
  // A day can be an hour longer or shorter, where the clocks change.
  const days = Math.round((midnight(now) - midnight(at)) / DAY_MS);
  if (days <= 0) {
    return 'Today';
  }
  if (days === 1) {
    return 'Yesterday';
  }
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Date(at).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/**
 * The day to say above each task: above the first of each day, and only
 * where the time of a message is known.
 */
export function daysOf(tasks: readonly Task[], now: number): readonly (string | undefined)[] {
  let last: string | undefined;
  return tasks.map(({ entries: [first] }) => {
    const at = first?.kind === 'user' ? first.at : undefined;
    const day = at === undefined ? undefined : dayWords(at, now);
    if (day === undefined || day === last) {
      return undefined;
    }
    last = day;
    return day;
  });
}
