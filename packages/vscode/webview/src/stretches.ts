import type { ReplyPart, ToolNote } from '../../src/panelProtocol';
import { formatElapsed } from './timing';
import { toolLine } from './toolWords';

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
 * not end one.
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
    if (last?.kind === 'stretch') {
      blocks[blocks.length - 1] = { ...last, items: [...last.items, part] };
    } else {
      blocks.push({ kind: 'stretch', key: keyOf(part), items: [part] });
    }
  }
  return blocks;
}

/** What the folded line counts, in the order it says it. */
const KINDS = [
  'read',
  'searched',
  'listed',
  'created',
  'changed',
  'ran',
  'looked back',
  'summarized',
  'other',
] as const;
type Kind = (typeof KINDS)[number];

const KIND_OF: Readonly<Record<string, Kind>> = {
  read_file: 'read',
  search_text: 'searched',
  list_files: 'listed',
  create_file: 'created',
  edit_file: 'changed',
  run_command: 'ran',
  undo_changes: 'looked back',
  shorten_chat: 'summarized',
};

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

/**
 * The words of a stretch that has ended, in one line: what succeeded, in a
 * fixed order so the eye finds each kind in its place, then what did not.
 * A request the person refused, or that was cancelled, was skipped. One
 * that was interrupted failed, unless the person stopped the reply: then
 * it was stopped. Requests that still run are not counted.
 */
export function stretchWords(
  items: readonly StretchItem[],
  options: { readonly stopped?: boolean } = {},
): string {
  const steps = items.filter((item) => item.kind === 'tool');
  if (steps.length === 0) {
    // Thinking alone is told as it is today.
    const ms = items.reduce(
      (sum, item) => sum + (item.kind === 'thinking' ? (item.elapsedMs ?? 0) : 0),
      0,
    );
    return `Thought for ${formatElapsed(ms)}`;
  }
  const files = new Map<Kind, string[]>();
  const counts = new Map<Kind, number>();
  const others = new Set<string>();
  // Steps on files that name none: each is counted as a file of its own.
  const unnamed = new Map<Kind, number>();
  let failed = 0;
  let skipped = 0;
  let stopped = 0;
  for (const step of steps) {
    // A step whose end never came, in a stretch that is over, was stopped.
    if (step.state === undefined) {
      stopped += 1;
      continue;
    }
    if (step.state === 'failed' || step.state === 'interrupted') {
      if (step.state === 'interrupted' && options.stopped === true) {
        stopped += 1;
      } else {
        failed += 1;
      }
      continue;
    }
    if (step.state === 'refused' || step.state === 'cancelled') {
      skipped += 1;
      continue;
    }
    const kind = Object.hasOwn(KIND_OF, step.name) ? (KIND_OF[step.name] ?? 'other') : 'other';
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (kind === 'other') {
      others.add(step.name);
    }
    if (kind === 'read' || kind === 'created' || kind === 'changed') {
      if (step.target === undefined) {
        unnamed.set(kind, (unnamed.get(kind) ?? 0) + 1);
      } else {
        const named = files.get(kind) ?? [];
        if (!named.includes(step.target)) {
          files.set(kind, [...named, step.target]);
        }
      }
    }
  }
  // A file made and then changed in the same stretch is told once, as made.
  const created = files.get('created') ?? [];
  files.set(
    'changed',
    (files.get('changed') ?? []).filter((path) => !created.includes(path)),
  );

  const words: string[] = [];
  for (const kind of KINDS) {
    const count = counts.get(kind);
    if (count === undefined) {
      continue;
    }
    const named = files.get(kind);
    switch (kind) {
      case 'read':
      case 'created':
      case 'changed': {
        const distinct = (named?.length ?? 0) + (unnamed.get(kind) ?? 0);
        if (distinct === 0) {
          break;
        }
        words.push(
          distinct === 1 && named?.[0] !== undefined
            ? `${kind} ${fileName(named[0])}`
            : `${kind} ${counted(distinct, 'file')}`,
        );
        break;
      }
      case 'searched':
        words.push(`searched ${times(count)}`);
        break;
      case 'listed':
        words.push(count === 1 ? 'listed files' : `listed files ${times(count)}`);
        break;
      case 'ran':
        words.push(`ran ${counted(count, 'command')}`);
        break;
      case 'looked back':
        words.push('looked at earlier changes');
        break;
      case 'summarized':
        words.push('summarized the chat');
        break;
      case 'other': {
        const [only] = others;
        words.push(
          others.size === 1 && only !== undefined
            ? `used ${only}${count === 1 ? '' : ` ${times(count)}`}`
            : `used ${counted(others.size, 'other tool')}`,
        );
        break;
      }
    }
  }
  if (failed > 0) {
    words.push(`${counted(failed, 'step')} failed`);
  }
  if (stopped > 0) {
    words.push(`${counted(stopped, 'step')} stopped`);
  }
  if (skipped > 0) {
    words.push(`${counted(skipped, 'step')} skipped`);
  }
  const line = words.join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** The last part of a target, or the target. */
function shortTarget(target: string | undefined): string {
  return target === undefined ? '' : fileName(target);
}

/**
 * The words of the live line of a stretch still at work. A request that
 * waits for the person says what it wants; else the request that started
 * last says what it does, with how many others run beside it; else a
 * request that waits for its turn says so; else `otherwise` (thinking, or
 * working). Then how many steps are done. A request that waits for its
 * turn neither runs nor is done.
 */
export function liveWords(items: readonly StretchItem[], otherwise: string): string {
  const steps = items.filter((item) => item.kind === 'tool');
  const asking = steps.find(
    (step) =>
      step.state === undefined && (step.command?.waiting === true || step.change?.waiting === true),
  );
  if (asking !== undefined) {
    if (asking.command !== undefined) {
      return toolLine(asking, true).label;
    }
    const verb = asking.name === 'create_file' ? 'create' : 'change';
    return `Wants to ${verb} ${shortTarget(asking.target)}`.trim();
  }
  const open = steps.filter((step) => step.state === undefined);
  const running = open.filter((step) => step.draft !== 'written');
  const done = steps.length - open.length;
  const latest = running.at(-1);
  const next = open.find((step) => step.draft === 'written');
  let words = otherwise;
  if (latest !== undefined) {
    words = toolLine(latest, true).label;
    if (running.length > 1) {
      words += ` and ${String(running.length - 1)} more`;
    }
  } else if (next !== undefined) {
    words = toolLine(next, true).label;
  }
  return done === 0 ? words : `${words}, ${counted(done, 'step')} done`;
}

/**
 * The words of the row of a stretch while a request in it waits for the
 * person. The question says for itself what it wants, under the row: the
 * row says that the work waits, and how many steps are done, so what was
 * done before the question keeps its own words.
 */
export function waitingWords(items: readonly StretchItem[]): string {
  const done = items.filter((item) => item.kind === 'tool' && item.state !== undefined).length;
  const words = 'Waiting for your answer';
  return done === 0 ? words : `${words}, ${counted(done, 'step')} done`;
}
