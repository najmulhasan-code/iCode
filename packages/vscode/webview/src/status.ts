import { type ReplyPart, usedTools } from '../../src/panelProtocol';
import { type LineColor, type Step, isGoing, isKeeping } from './replyRows';
import { askedAbout } from './store';
import type { Shown } from './tasks';
import { CLOCK_AFTER_MS, formatElapsed } from './timing';
import { aboutOf, fileName, isFileStep, isLook, stateOf, verbOf } from './toolWords';

/**
 * What goes on now, in a few words, at the end of the line. It is the only
 * place that says so, and it says only what the engine told.
 */
export interface Status {
  /**
   * Names the thing it is about: the time beside the words counts from
   * when this last changed.
   */
  readonly about: string;
  readonly words: string;
  readonly color: LineColor;
  /** Nothing moves: the person is asked, or the work is over. */
  readonly rests: boolean;
}

/** The longest thing a status names. What is longer is cut, since its box has it whole. */
const LONGEST = 44;

/** One line of a command or a pattern, short enough for the status. */
function short(text: string): string {
  const [line = ''] = text.trim().split('\n');
  return line.length <= LONGEST && line === text.trim()
    ? line
    : `${line.slice(0, LONGEST).trimEnd()}…`;
}

/** The status of a request, with what it works on by a name that is short. */
function statusOfStep(step: Step, command: string | undefined): Status {
  const state = stateOf(step, true);
  const about = `call ${String(step.call)}`;
  if (state === 'reading') {
    return { about: `${about} answer`, words: 'Reading your answer', color: 'talk', rests: false };
  }
  // What only looks begins the moment it is written.
  const now = state === 'soon' && isLook(step) ? 'going' : state;
  // The command of a request to put files back is a list of them, which its box shows.
  const target =
    (step.name === 'undo_changes' ? undefined : step.command?.command) ?? command ?? aboutOf(step);
  const named = step.name === 'read_file' || isFileStep(step) ? fileName(target) : short(target);
  const what = VERB_ALONE.has(step.name) ? named : `${step.name} ${named}`;
  return {
    about: `${about} ${now}`,
    words: `${verbOf(step, now)} ${what}`.trim(),
    color: isLook(step)
      ? 'look'
      : isFileStep(step)
        ? 'file'
        : step.name === 'shorten_chat'
          ? 'memory'
          : 'tool',
    rests: false,
  };
}

/** The tools whose verb says what they do. Any other is named. */
const VERB_ALONE: ReadonlySet<string> = new Set([
  'read_file',
  'search_text',
  'list_files',
  'edit_file',
  'create_file',
  'run_command',
  'command_output',
  'stop_command',
  'undo_changes',
  'shorten_chat',
]);

/** What a request that waits for a yes would do. Its box shows the whole of it. */
function deedOf(step: Step): string {
  if (step.name === 'undo_changes') {
    return 'put these files back';
  }
  if (step.change === undefined) {
    return 'run this command';
  }
  const verb = step.name === 'create_file' ? 'write' : 'edit';
  return `${verb} ${fileName(step.change.change.path)}`;
}

/** What goes on in a reply that is being written. */
export function statusOf(
  parts: readonly ReplyPart[],
  thinking: readonly { readonly elapsedMs?: number | undefined }[],
  /** The command a request about one in the background names by its number. */
  commandOf: (call: number) => string | undefined = () => undefined,
): Status {
  const steps = parts.filter((part) => part.kind === 'tool').filter((step) => !isKeeping(step));
  const call = askedAbout(parts);
  if (call !== undefined) {
    const asked = steps.find((one) => one.call === call);
    const words = `Waiting for your OK${asked === undefined ? '' : ` to ${deedOf(asked)}`}`;
    return { about: 'asked', words, color: 'answer', rests: true };
  }
  const step =
    steps.findLast((one) => isGoing(one) && !isBegun(one)) ??
    steps.findLast((one) => one.state === undefined && one.draft === 'written');
  if (step !== undefined) {
    return statusOfStep(step, commandOf(step.call));
  }
  const last = parts.at(-1);
  const thinks = thinking.some((block) => block.elapsedMs === undefined);
  if (last?.kind === 'text' && !thinks) {
    return { about: `text ${String(parts.length)}`, words: 'Typing', color: 'talk', rests: false };
  }
  if (parts.length === 0 && thinking.length === 0) {
    return { about: 'sent', words: 'Reading your message', color: 'talk', rests: false };
  }
  return {
    about: `thinking ${String(parts.length)}`,
    words: 'Thinking',
    color: 'talk',
    rests: false,
  };
}

/**
 * Whether the model has only begun to write a request, and what it is about
 * is not known: for the person that is thinking still.
 */
const isBegun = (step: Step): boolean =>
  step.draft === 'writing' && step.target === undefined && step.lines === undefined;

/** How the last task ended, at the end of the line. */
export interface Ending {
  readonly words: 'Done' | 'Stopped' | 'Failed' | 'Not sent';
  /** How long all of it took, where that is known and worth saying. */
  readonly took?: string;
}

/**
 * How the conversation ended, while nothing goes on in it. Nothing is said
 * where that is not known, as of a saved reply that broke off: the line
 * about it in the chat tells all there is to tell.
 */
export function endingOf(shown: readonly Shown[]): Ending | undefined {
  const at = shown.findLastIndex((entry) => entry.kind !== 'notice');
  const [before, last] = [shown[at - 1], shown[at]];
  if (last?.kind === 'reply') {
    const { stopReason, parts, elapsedMs } = last;
    if (stopReason === undefined) {
      return undefined;
    }
    return stopReason === 'end'
      ? { words: 'Done', ...tookOf('in', elapsedMs, parts) }
      : { words: 'Stopped', ...tookOf('after', elapsedMs, parts) };
  }
  if (last?.kind !== 'error') {
    return undefined;
  }
  // What was written before a failure is a reply without an end. A failure
  // that follows neither that nor a message is of one that was never sent.
  const written = before?.kind === 'reply' && before.stopReason === undefined;
  return written || before?.kind === 'user'
    ? {
        words: 'Failed',
        ...tookOf('after', last.elapsedMs, written ? before.parts : undefined),
      }
    : { words: 'Not sent' };
}

/** The time of a task. A few words that came in a moment were no work, and need none. */
function tookOf(
  link: 'in' | 'after',
  elapsedMs: number | undefined,
  parts: readonly ReplyPart[] = [],
): { readonly took?: string } {
  return elapsedMs === undefined || elapsedMs < (usedTools(parts) ? 1000 : CLOCK_AFTER_MS)
    ? {}
    : { took: `${link} ${formatElapsed(elapsedMs)}` };
}
