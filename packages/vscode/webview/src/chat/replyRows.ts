import type { ReplyPart, SentPart, ToolNote } from '../../../src/chats/replyParts';
import type { ChatEntry } from '../../../src/panelProtocol';
import { waitingIn } from '../store';
import {
  aboutOf,
  endedWell,
  endedWords,
  isFileStep,
  isInBoxBefore,
  isKnown,
  isLook,
  putBack,
  questionAbout,
  questionOf,
  stateOf,
} from '../tools/toolWords';

/** A tool request of a reply. */
export type Step = Extract<ReplyPart, { kind: 'tool' }>;

/**
 * One row of a reply. Each has its own part of the line that runs beside it.
 * Files read in a row share one row, and so do more than a few files changed
 * in a row. Everything else has a row of its own.
 */
export type ReplyRow =
  /** Words of the model. */
  | { readonly kind: 'text'; readonly key: string; readonly text: string }
  | { readonly kind: 'reads'; readonly key: string; readonly steps: readonly Step[] }
  | { readonly kind: 'files'; readonly key: string; readonly steps: readonly Step[] }
  | { readonly kind: 'step'; readonly key: string; readonly step: Step }
  /** The question of a request, once it is answered. Until then the end of the line asks it. */
  | { readonly kind: 'asked'; readonly key: string; readonly text: string }
  /** What the person answered to the question of a request, or sent while the reply was written. */
  | {
      readonly kind: 'answered';
      readonly key: string;
      readonly text: string;
      /** What became of it, when it is not simply read. */
      readonly note?: string;
      /** Sent while the reply was written, and shown nowhere else in the chat. */
      readonly joined?: true;
    };

/** The words for a message the person asked back when the model had read it. */
export const STAYS = 'Already read, so it stays';

/** What is said beside a message the model read, when something came of it since. */
function noteOf({ state, late }: SentPart): string | undefined {
  return state === 'dropped'
    ? 'Not needed any more'
    : state === 'taken'
      ? 'Taken back'
      : state === 'left'
        ? 'Not started'
        : late === true
          ? STAYS
          : undefined;
}

/** The request by which a message is kept for later. The message itself shows that it is. */
export const isKeeping = (step: ToolNote): boolean => step.name === 'do_next';

/** The most files changed in a row that keep a row each. */
const FILES_APART = 3;

/**
 * Whether a request has anything to show yet: what it is about must be known
 * first, and what only looks waits until the model has written it.
 */
function isShown(step: Step): boolean {
  return (
    isKnown(step) &&
    step.behind !== true &&
    !isInBoxBefore(step) &&
    !(step.draft === 'writing' && isLook(step))
  );
}

/** How many requests of the reply come after those that wait, without the ones that are one change with them. */
export function stepsAfter(parts: readonly ReplyPart[], waiting: readonly ToolNote[]): number {
  const open = parts
    .slice(parts.findIndex((part) => part.kind === 'tool' && part.call === waiting[0]?.call))
    .filter((part) => part.kind === 'tool' && part.state === undefined && !isKeeping(part));
  const theirs = waiting.reduce((sum, { change }) => sum + (change?.change.edits ?? 1), 0);
  return Math.max(0, open.length - theirs);
}

/** How many requests of the model a row shows. */
export const stepsIn = (row: ReplyRow): number =>
  'steps' in row ? row.steps.length : row.kind === 'step' ? 1 : 0;

/**
 * The rows of a reply, in the order things happened. `live`: it is still being
 * written. While the person is asked about a request, its box is the last row,
 * or those of all files they are asked about at once:
 * the question stands right under it at the end of the line, and what the
 * model wrote after it waits for the answer.
 */
export function rowsOf(parts: readonly ReplyPart[], live: boolean): readonly ReplyRow[] {
  const rows: ReplyRow[] = [];
  let texts = 0;
  // White space waits: it is kept only when more text follows it.
  let space = '';
  // Something came between two pieces of text that has no row: they stay two.
  let apart = false;
  const asked = live ? waitingIn(parts).at(-1)?.call : undefined;
  for (const part of parts) {
    const last = rows.at(-1);
    if (part.kind === 'text') {
      if (part.text.trim() === '') {
        space += part.text;
        continue;
      }
      if (last?.kind === 'text' && !apart) {
        rows[rows.length - 1] = { ...last, text: last.text + space + part.text };
      } else {
        // Named by its number, so it keeps its place as the reply grows.
        rows.push({ kind: 'text', key: `text ${String(texts)}`, text: space + part.text });
        texts += 1;
      }
      space = '';
      apart = false;
      continue;
    }
    space = '';
    if (part.kind === 'sent') {
      if (part.state === 'next') {
        apart = true;
        continue;
      }
      const note = noteOf(part);
      rows.push({
        kind: 'answered',
        key: `sent ${String(part.key)}`,
        text: part.text,
        ...(note === undefined ? {} : { note }),
        ...(part.state !== 'taken' ? { joined: true as const } : {}),
      });
      continue;
    }
    if (isKeeping(part)) {
      apart = true;
      continue;
    }
    const said = part.command?.said ?? part.change?.said;
    if (isShown(part)) {
      const before = rows.at(-1);
      const joins = part.name === 'read_file' && goesOn(part, live);
      if (joins && before?.kind === 'reads') {
        rows[rows.length - 1] = { ...before, steps: [...before.steps, part] };
      } else {
        const key = `call ${String(part.call)}`;
        rows.push(
          joins ? { kind: 'reads', key, steps: [part] } : { kind: 'step', key, step: part },
        );
      }
    }
    if (part.call === asked) {
      break;
    }
    if (said !== undefined) {
      // Under its box, where the end of the line asked it: nothing moves at the answer.
      const together = part.change?.together ?? 1;
      const answered = parts
        .slice(0, parts.indexOf(part) + 1)
        .filter((one): one is Step => one.kind === 'tool' && one.change !== undefined);
      const text = together === 1 ? questionOf(part) : questionAbout(answered.slice(-together));
      rows.push({ kind: 'asked', key: `question ${String(part.call)}`, text });
      rows.push({ kind: 'answered', key: `answer ${String(part.call)}`, text: said });
    }
  }
  return filesTogether(rows);
}

/** Whether a read goes well so far. One that did not, or never ended, has a row of its own. */
const goesOn = ({ state }: Step, live: boolean): boolean =>
  state === undefined ? live : state === 'succeeded';

/** Puts files that were changed one straight after another in one row, once there are many. */
function filesTogether(rows: readonly ReplyRow[]): readonly ReplyRow[] {
  const out: ReplyRow[] = [];
  let run: Step[] = [];
  const close = (): void => {
    const [first] = run;
    if (first !== undefined && run.length > FILES_APART) {
      out.push({ kind: 'files', key: `files ${String(first.call)}`, steps: run });
    } else {
      out.push(
        ...run.map((step) => ({ kind: 'step', key: `call ${String(step.call)}`, step }) as const),
      );
    }
    run = [];
  };
  for (const row of rows) {
    if (row.kind === 'step' && isFileStep(row.step) && row.step.state === 'succeeded') {
      run.push(row.step);
    } else {
      close();
      out.push(row);
    }
  }
  close();
  return out;
}

/** What a part of the line stands for. Each has a colour of its own. */
export type LineColor = 'talk' | 'answer' | 'look' | 'command' | 'bad' | 'tool' | 'file' | 'memory';

/**
 * The part of the line beside a row, which shows how things ended: a command
 * is grey while it runs and has the colour of one that passed only once it
 * did, and what failed has a colour of its own.
 */
export function lineOf(
  row: ReplyRow,
  around: { live: boolean; answer: boolean; facts: BackgroundFacts },
): LineColor {
  switch (row.kind) {
    case 'text':
      return around.answer ? 'answer' : 'talk';
    case 'asked':
      return 'answer';
    case 'answered':
      return 'talk';
    case 'reads':
      return 'look';
    case 'files':
      return 'file';
    case 'step':
      return lineOfStep(row.step, around.live, around.facts[String(row.step.call)]);
  }
}

function lineOfStep(step: Step, live: boolean, fact: BackgroundFact | undefined): LineColor {
  const state = stateOf(step, live);
  if (state === 'failed') {
    return 'bad';
  }
  if (state === 'not' || state === 'stopped') {
    return 'tool';
  }
  if (step.name === 'undo_changes') {
    // It either put files back, which changes them, or looked at what could be.
    return state !== 'done' ? 'tool' : putBack(step) ? 'file' : 'look';
  }
  if (step.name === 'shorten_chat') {
    return 'memory';
  }
  if (isLook(step)) {
    return 'look';
  }
  if (isFileStep(step)) {
    return 'file';
  }
  if (step.name !== 'run_command' || state !== 'done') {
    return 'tool';
  }
  if (!isInBackground(step)) {
    return 'command';
  }
  // Started, and still running as far as anybody told.
  return fact?.ended === undefined || fact.ended.startsWith('stopped')
    ? 'tool'
    : endedWell(fact.ended)
      ? 'command'
      : 'bad';
}

/** Whether a request goes on now. One that is written whole and waits for its turn does not. */
export function isGoing(step: ToolNote): boolean {
  return step.state === undefined && step.draft !== 'written';
}

/** What is known of a command that runs in the background, for a box about it. */
export interface BackgroundFact {
  /** The command itself, for a request that names it by its number. */
  readonly command?: string;
  /** How it ended, for the request that started it. */
  readonly ended?: string;
}

/** The facts of a reply, by the number of the request each is about. */
export type BackgroundFacts = Readonly<Record<string, BackgroundFact>>;

const STARTED = /^runs in the background as (command \d+)$/;

/** Whether a command was started and goes on beside the reply. */
export function isInBackground(step: ToolNote): boolean {
  return STARTED.test(step.summary ?? '');
}

/**
 * What the chat tells of the commands it started in the background: a later
 * request, also of a later reply, can have stopped one or found it ended.
 * Given for each entry as text, which is the same while nothing new is known,
 * so that an entry is drawn again only when it is.
 */
export function backgroundFacts(
  replies: readonly (readonly ReplyPart[] | undefined)[],
): readonly string[] {
  const facts = replies.map((): Record<string, BackgroundFact> => ({}));
  // The last command that was given each name: an engine that starts again counts from one.
  const started = new Map<string, { readonly entry: number; readonly step: Step }>();
  replies.forEach((parts, entry) => {
    for (const step of parts ?? []) {
      if (step.kind !== 'tool') {
        continue;
      }
      const name = step.name === 'run_command' ? STARTED.exec(step.summary ?? '')?.[1] : undefined;
      if (name !== undefined) {
        started.set(name, { entry, step });
        continue;
      }
      const from =
        step.name === 'command_output' || step.name === 'stop_command'
          ? started.get(step.target ?? '')
          : undefined;
      const own = facts[entry];
      if (from === undefined || own === undefined) {
        continue;
      }
      own[String(step.call)] = { command: from.step.command?.command ?? aboutOf(from.step) };
      const { state, summary } = step;
      const start = facts[from.entry];
      if (state === 'succeeded' && summary !== undefined && summary !== 'still runs' && start) {
        start[String(from.step.call)] ??= { ended: endedWords(summary) };
      }
    }
  });
  return facts.map((one) => JSON.stringify(one));
}

/** The parts of an entry of the conversation, when it is a reply with tools. */
export function partsOf(
  entry: ChatEntry | { readonly kind: 'live'; readonly parts: readonly ReplyPart[] },
): readonly ReplyPart[] | undefined {
  return entry.kind === 'reply' || entry.kind === 'live' ? entry.parts : undefined;
}
