import type { ReplyPart, ToolNote } from '../../src/panelProtocol';
import { formatElapsed } from './timing';
import { peekOf } from './peekRows';
import { aboutOf, ranAtAll, toolLine } from './toolWords';

/**
 * A block of thinking of a reply. `afterCall` is how many tool requests
 * the reply had asked for when the block began: it sits after the request
 * numbered `afterCall - 1`, or before the first when it is 0 or unknown.
 */
export interface ThinkingBlock {
  readonly summary: string;
  readonly elapsedMs?: number | undefined;
  readonly afterCall?: number | undefined;
}

/** One thing a stretch did: a tool request, or a block of thinking with its number. */
export type StretchItem =
  | ({ readonly kind: 'tool' } & ToolNote)
  | ({ readonly kind: 'thinking'; readonly index: number } & ThinkingBlock);

/**
 * A reply as it is drawn: its text, and between the pieces of text the
 * stretches of work. A stretch is the longest run of tool requests and
 * thinking with no text between them; text that is only white space does
 * not end one. A command the person is asked about, or answered about, always
 * begins one: what came before the question is told before it, and what the
 * command did after the answer.
 */
export type ReplyBlock =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'stretch';
      /** Its first request or block of thinking, which names it while the reply grows. */
      readonly key: string;
      readonly items: readonly StretchItem[];
    };

function keyOf(item: StretchItem): string {
  return item.kind === 'tool' ? `call ${String(item.call)}` : `thought ${String(item.index)}`;
}

/**
 * The parts of a reply with its thinking put in place: a block goes right
 * after the request it followed, so text the model wrote after that
 * request comes after the block.
 */
function placed(
  parts: readonly ReplyPart[],
  thinking: readonly ThinkingBlock[],
): (ReplyPart | StretchItem)[] {
  const after = new Map<number, StretchItem[]>();
  const first: StretchItem[] = [];
  thinking.forEach((block, index) => {
    const item: StretchItem = { kind: 'thinking', index, ...block };
    const call = (block.afterCall ?? 0) - 1;
    if (call < 0 || !parts.some((part) => part.kind === 'tool' && part.call === call)) {
      // Before the first request, or after one not yet told: at the start, or at the end.
      if (call < 0) {
        first.push(item);
      } else {
        after.set(Number.POSITIVE_INFINITY, [...(after.get(Number.POSITIVE_INFINITY) ?? []), item]);
      }
      return;
    }
    after.set(call, [...(after.get(call) ?? []), item]);
  });
  const out: (ReplyPart | StretchItem)[] = [...first];
  for (const part of parts) {
    out.push(part);
    if (part.kind === 'tool') {
      out.push(...(after.get(part.call) ?? []));
    }
  }
  out.push(...(after.get(Number.POSITIVE_INFINITY) ?? []));
  return out;
}

/** The text of a reply and its stretches of work, in the order they came. */
export function stretchesOf(
  parts: readonly ReplyPart[],
  thinking: readonly ThinkingBlock[] = [],
): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  const waits = parts.find((part) => part.kind === 'tool' && isAsked(part));
  // White space waits: it is kept only when text, not work, follows it.
  let space = '';
  for (const part of placed(parts, thinking)) {
    const last = blocks.at(-1);
    if (part.kind === 'text') {
      if (part.text.trim() === '' && last?.kind !== 'text') {
        space += part.text;
        continue;
      }
      const text = space + part.text;
      space = '';
      if (last?.kind === 'text') {
        blocks[blocks.length - 1] = { kind: 'text', text: last.text + text };
      } else {
        blocks.push({ kind: 'text', text });
      }
      continue;
    }
    space = '';
    const asked = part.kind === 'tool' && (part === waits || part.command?.said !== undefined);
    if (last?.kind === 'stretch' && !asked) {
      blocks[blocks.length - 1] = { ...last, items: [...last.items, part] };
    } else {
      blocks.push({ kind: 'stretch', key: keyOf(part), items: [part] });
    }
  }
  return blocks;
}

/** What the folded line tells of, in the order it says it. */
const KINDS = ['read', 'searched', 'listed', 'created', 'changed', 'ran', 'other'] as const;
type Kind = (typeof KINDS)[number];

const KIND_OF: Readonly<Record<string, Kind>> = {
  read_file: 'read',
  search_text: 'searched',
  list_files: 'listed',
  create_file: 'created',
  edit_file: 'changed',
  run_command: 'ran',
};

/** The most names the line says of one kind: with more, it says two and counts the rest. */
const NAMES = 3;

/** The longest command or search that is said word for word in the line. */
const SAID_WHOLE = 40;

/** A tool request of a stretch. */
export type Step = Extract<StretchItem, { kind: 'tool' }>;

/** The last part of a path, which names a file in a line. */
function fileName(path: string): string {
  return (
    path
      .split(/[\\/]/)
      .filter((piece) => piece !== '')
      .at(-1) ?? path
  );
}

function times(count: number): string {
  return count === 1 ? 'once' : `${String(count)} times`;
}

function counted(count: number, one: string): string {
  return `${String(count)} ${one}${count === 1 ? '' : 's'}`;
}

/** Names as a person would say them: "a, b and c", or "a, b and 4 more files". */
function spoken(names: readonly string[]): string {
  if (names.length > NAMES) {
    return `${names.slice(0, 2).join(', ')} and ${counted(names.length - 2, 'more file')}`;
  }
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

/** What the steps of one kind did that succeeded, in words. */
function doneWords(kind: Kind, steps: readonly Step[]): string {
  const about = [...new Set(steps.map(aboutOf))];
  // Said word for word when that stays short: a search for one thing, a plain command.
  const short =
    about.length < NAMES && about.every((one) => one !== '' && one.length <= SAID_WHOLE);
  switch (kind) {
    case 'read':
    case 'created':
    case 'changed': {
      const named = about.filter((path) => path !== '');
      // A step that names no file is counted as a file of its own.
      const unnamed = steps.filter((step) => aboutOf(step) === '').length;
      return unnamed > 0
        ? `${kind} ${counted(named.length + unnamed, 'file')}`
        : `${kind} ${spoken(named.map(fileName))}`;
    }
    case 'searched':
      return short ? `searched for ${spoken(about)}` : `searched ${times(steps.length)}`;
    case 'listed':
      return 'looked at the files';
    case 'ran':
      if (!short) {
        return `ran ${counted(steps.length, 'command')}`;
      }
      return `ran ${spoken(about)}${about.length === 1 && steps.length > 1 ? ` ${times(steps.length)}` : ''}`;
    case 'other': {
      const others = [...new Set(steps.map((step) => step.name))];
      return others.length === 1
        ? `used ${others[0] ?? ''}${steps.length === 1 ? '' : ` ${times(steps.length)}`}`
        : `used ${counted(others.length, 'other tool')}`;
    }
  }
}

/**
 * The words of steps that are over, in one sentence: what succeeded, by
 * name, in a fixed order so the eye finds each kind in its place, then what
 * did not. A command that failed is named. A request the person refused, or
 * that was cancelled, was skipped. One that was interrupted failed, unless
 * the person stopped the reply: then it was stopped.
 */
export function stretchWords(
  items: readonly StretchItem[],
  options: { readonly stopped?: boolean } = {},
): string {
  const steps = items.filter((item) => item.kind === 'tool');
  if (steps.length === 0) {
    // Thinking alone is told by its time.
    const ms = items.reduce(
      (sum, item) => sum + (item.kind === 'thinking' ? (item.elapsedMs ?? 0) : 0),
      0,
    );
    return `Thought for ${formatElapsed(ms)}`;
  }
  const done = new Map<Kind, Step[]>();
  const failed: Step[] = [];
  let skipped = 0;
  let stopped = 0;
  for (const step of steps) {
    if (
      // A step whose end never came, in a stretch that is over, was stopped.
      step.state === undefined ||
      (step.state === 'interrupted' && options.stopped === true)
    ) {
      stopped += 1;
    } else if (step.state === 'failed' || step.state === 'interrupted') {
      failed.push(step);
    } else if (step.state === 'refused' || step.state === 'cancelled') {
      skipped += 1;
    } else {
      const kind = Object.hasOwn(KIND_OF, step.name) ? (KIND_OF[step.name] ?? 'other') : 'other';
      done.set(kind, [...(done.get(kind) ?? []), step]);
    }
  }
  // A file made and then changed in the same stretch is told once, as made.
  const created = new Set((done.get('created') ?? []).map(aboutOf));
  done.set(
    'changed',
    (done.get('changed') ?? []).filter(
      (step) => aboutOf(step) === '' || !created.has(aboutOf(step)),
    ),
  );

  const [first] = failed;
  // A command keeps its own letters, also where it begins the line.
  let command = '';
  if (first !== undefined && ranAtAll(first)) {
    const about = aboutOf(first);
    if (
      about.length <= SAID_WHOLE &&
      failed.every((step) => ranAtAll(step) && aboutOf(step) === about)
    ) {
      command = about;
    }
  }
  // What it came to counts: a command that worked before it failed has failed.
  const worked =
    command !== '' &&
    steps.findLast((step) => step.name === 'run_command' && aboutOf(step) === command)?.state ===
      'succeeded';
  if (command !== '') {
    done.set(
      'ran',
      (done.get('ran') ?? []).filter((step) => aboutOf(step) !== command),
    );
  }

  const words: string[] = [];
  for (const kind of KINDS) {
    const of = done.get(kind) ?? [];
    if (of.length > 0) {
      words.push(doneWords(kind, of));
    }
  }
  if (command !== '') {
    words.push(`${command} failed${worked ? ' at first, then worked' : ''}`);
  } else if (failed.length > 0) {
    words.push(`${counted(failed.length, 'step')} failed`);
  }
  if (stopped > 0) {
    words.push(`${counted(stopped, 'step')} stopped`);
  }
  if (skipped > 0) {
    words.push(`${counted(skipped, 'step')} skipped`);
  }
  const line = words.join(', ');
  return command !== '' && line.startsWith(command)
    ? line
    : line.charAt(0).toUpperCase() + line.slice(1);
}

/** A command that waits for the person's answer. */
export function isAsked(note: ToolNote): boolean {
  return note.state === undefined && note.command?.waiting === true;
}

/** A request that waits for the person's answer. */
export function waitsForAnswer(item: StretchItem): boolean {
  return (
    item.kind === 'tool' &&
    item.state === undefined &&
    (item.command?.waiting === true || item.change?.waiting === true)
  );
}

/** How many finished steps keep a line of their own while the work goes on. */
export const RECENT_STEPS = 3;

/**
 * The parts of a stretch at work. `recent` has a line for each step: those
 * that go on or wait for their turn, and the last few that ended. What was
 * done before them is `earlier`, told in one sentence, so that a long piece
 * of work never grows into a long list. A request that waits for the person
 * is in neither: it is asked about by itself.
 */
export function atWorkParts(items: readonly StretchItem[]): {
  readonly earlier: readonly StretchItem[];
  readonly recent: readonly Step[];
} {
  const steps = items
    .filter((item) => item.kind === 'tool')
    .filter((item) => !waitsForAnswer(item));
  const ended = steps.filter((step) => step.state !== undefined);
  const old = new Set<StretchItem>(ended.slice(0, -RECENT_STEPS));
  return {
    earlier: items.filter((item) =>
      item.kind === 'tool'
        ? old.has(item)
        : item.elapsedMs !== undefined && item.summary.trim() !== '',
    ),
    recent: steps.filter((step) => !old.has(step)),
  };
}

/**
 * The step whose work is seen under its line: the last that goes on and has
 * something to see. While the model only begins the next step, or thinks,
 * the last step that ended can still be read. Once the next one runs, the
 * one before it closes.
 */
export function seenStep(recent: readonly Step[]): Step | undefined {
  const going = recent.filter((step) => step.state === undefined && step.draft !== 'written');
  const seen = going.findLast((step) => peekOf(step) !== undefined);
  if (seen !== undefined || going.some((step) => step.draft === undefined)) {
    return seen;
  }
  // A file that is written whole and waits for its turn can be read as well.
  const last = recent.findLast((step) => step.state !== undefined || step.draft === 'written');
  return last !== undefined && peekOf(last) !== undefined ? last : undefined;
}

/** What the model does once its steps have ended and it has written nothing yet. */
export function betweenWords(items: readonly StretchItem[]): string {
  const last = items.filter((item) => item.kind === 'tool').at(-1);
  if (last === undefined) {
    return 'Thinking';
  }
  const command = aboutOf(last);
  return last.name === 'run_command' &&
    last.output !== undefined &&
    command !== '' &&
    command.length <= SAID_WHOLE
    ? `Reading what ${command} wrote`
    : 'Thinking about the next step';
}

/** The words of the step that goes on now, for a screen reader, or nothing between steps. */
export function goingWords(items: readonly StretchItem[]): string {
  const step = items
    .filter((item) => item.kind === 'tool')
    .findLast((item) => item.state === undefined && item.draft !== 'written');
  return step === undefined ? '' : toolLine(step, true).label;
}

/** What a change that waits for the person would do, or nothing when none waits. */
export function wantsWords(items: readonly StretchItem[]): string | undefined {
  const asking = items.filter((item) => item.kind === 'tool').find(waitsForAnswer);
  if (asking === undefined) {
    return undefined;
  }
  const verb = asking.name === 'create_file' ? 'create' : 'change';
  return `Wants to ${verb} ${fileName(asking.target ?? asking.change?.change.path ?? '')}`.trim();
}
