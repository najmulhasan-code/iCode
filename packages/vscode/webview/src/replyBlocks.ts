import type { ChatEntry, ReplyPart, ToolNote } from '../../src/panelProtocol';
import { aboutOf, endedWords, isLook } from './toolWords';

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

/** A tool request of a reply. */
export type Step = Extract<ReplyPart, { kind: 'tool' }>;

/** A block of thinking with its number, which names it while the reply grows. */
type Thought = { readonly kind: 'thinking'; readonly index: number } & ThinkingBlock;

/**
 * A reply as it is drawn, from top to bottom. Each tool request has a box of
 * its own, and boxes keep their place. Requests that only look, one straight
 * after another, share one box with a line for each. Between two pieces of
 * text the model may think many times: that is one line, where it first
 * thought, with the time of all of it.
 */
export type ReplyBlock =
  | { readonly kind: 'text'; readonly key: string; readonly text: string }
  | { readonly kind: 'thought'; readonly key: string; readonly thoughts: readonly ThinkingBlock[] }
  | { readonly kind: 'steps'; readonly key: string; readonly steps: readonly Step[] };

/**
 * The parts of a reply with its thinking put in place: a block goes right
 * after the request it followed, so text the model wrote after that
 * request comes after the block.
 */
function placed(
  parts: readonly ReplyPart[],
  thinking: readonly ThinkingBlock[],
): (ReplyPart | Thought)[] {
  const after = new Map<number, Thought[]>();
  thinking.forEach((block, index) => {
    const call = (block.afterCall ?? 0) - 1;
    // Before the first request, or after one not yet told: at the start, or at the end.
    const at =
      call < 0
        ? -1
        : parts.some((part) => part.kind === 'tool' && part.call === call)
          ? call
          : Number.POSITIVE_INFINITY;
    after.set(at, [...(after.get(at) ?? []), { kind: 'thinking', index, ...block }]);
  });
  return [
    ...(after.get(-1) ?? []),
    ...parts.flatMap((part): (ReplyPart | Thought)[] =>
      part.kind === 'tool' ? [part, ...(after.get(part.call) ?? [])] : [part],
    ),
    ...(after.get(Number.POSITIVE_INFINITY) ?? []),
  ];
}

/**
 * The blocks of a reply, in the order things happened. Thinking that goes on
 * still is in none of them: it is told under the last one.
 */
export function blocksOf(
  parts: readonly ReplyPart[],
  thinking: readonly ThinkingBlock[] = [],
): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  // White space waits: it is kept only when text, not work, follows it.
  let space = '';
  // Where the thinking since the last text is, once there was any.
  let thought = -1;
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
        blocks[blocks.length - 1] = { ...last, text: last.text + text };
      } else {
        // Named by what it follows, so it keeps its place as the reply grows.
        blocks.push({ kind: 'text', key: `text after ${last?.key ?? 'start'}`, text });
      }
      thought = -1;
      continue;
    }
    space = '';
    if (part.kind === 'thinking') {
      if (part.elapsedMs === undefined) {
        continue;
      }
      const known = blocks[thought];
      if (known?.kind === 'thought') {
        blocks[thought] = { ...known, thoughts: [...known.thoughts, part] };
      } else {
        thought = blocks.length;
        blocks.push({ kind: 'thought', key: `thought ${String(part.index)}`, thoughts: [part] });
      }
      continue;
    }
    if (last?.kind === 'steps' && isLook(part) && last.steps.every(isLook)) {
      blocks[blocks.length - 1] = { ...last, steps: [...last.steps, part] };
    } else {
      blocks.push({ kind: 'steps', key: `call ${String(part.call)}`, steps: [part] });
    }
  }
  return blocks;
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
