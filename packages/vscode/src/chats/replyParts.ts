import type { ProposedChange, ToolState } from '@icode/protocol';
import { isAmount } from '../changes/shownChanges';

// A reply as the page shows it, part by part: text, tool requests and messages
// sent meanwhile, and how each step of a reply changes them. This file has no
// dependency on Node or on VS Code, since the page, which runs in a browser,
// uses it too.

/**
 * A change to a file that a tool request would make, as a chat shows it.
 * While `waiting`, the person is asked about it, and answers with a message
 * they write, as for a command.
 */
export interface ChangeNote {
  readonly change: ProposedChange;
  readonly waiting: boolean;
  /** The message the person wrote as their answer, once they answered. */
  readonly said?: string;
  /** What they wrote is being read. The change is not made while it is. */
  readonly reading?: true;
  /** How many changes the person answered at once, when they were more than this one. */
  readonly together?: number;
}

/** What can be said about a command: to run it once, to run it and allow it for good, or not to run it. */
export type CommandAnswer = 'accept' | 'always' | 'refuse';

/**
 * A command a tool request would run, as a chat shows it. While `waiting`,
 * the person is asked about it, in words, and answers with a message they
 * write. `always` says that it can be allowed for good for this project; a
 * command that cannot be read with certainty, or that changes how its own
 * parts run, is asked about each time.
 */
export interface CommandNote {
  readonly command: string;
  /** What the model asks the person with, in its own words. They are drawn as plain text. */
  readonly question?: string;
  readonly waiting: boolean;
  readonly always: boolean;
  /** The message the person wrote as their answer, once they answered. */
  readonly said?: string;
  /** What they wrote is being read. The command does not run while it is. */
  readonly reading?: true;
  /** The command keeps running after the reply, until it is stopped or its chat is closed. */
  readonly background?: true;
  /**
   * What an answer of "always" allows from then on: each plain command of
   * the line that does more than look, as its words with a space between.
   * Each is allowed by itself, also outside this line, and is drawn on a
   * line of its own.
   */
  readonly parts?: readonly string[];
}

/**
 * One request of the model for a tool, as a chat shows it. `call` tells the
 * requests of one reply apart. `target` and `summary` are short words of the
 * engine: what the tool works on, and how it went. A request without a
 * state has not ended, or its end was never told.
 */
export interface ToolNote {
  readonly call: number;
  readonly name: string;
  readonly target?: string;
  readonly state?: ToolState;
  readonly summary?: string;
  /**
   * What the request got: what a command wrote, the lines of a file that
   * were read, or what a search found. Before the request ended: the end of
   * what a command wrote so far.
   */
  readonly output?: string;
  /**
   * How many lines of a file's content the model has written so far. Only
   * while the model still writes the request: it goes once the request is
   * looked at or run.
   */
  readonly lines?: number;
  /**
   * Set while nothing but the writing of the request was told: `writing`
   * while the model still writes it, `written` once the model wrote it whole
   * and it waits for its turn to run. It goes once the request is looked at
   * or run, or has ended.
   */
  readonly draft?: 'writing' | 'written';
  /**
   * The person was asked about a request before this one, which waits behind
   * it and is not shown: the question is the last thing in sight. It goes
   * once this one is looked at or run, or has ended.
   */
  readonly behind?: true;
  /**
   * The last lines of a file's content that the model wrote, with the number
   * of the first of them in that content. They stay until the change the
   * request makes is known, or the request has ended.
   */
  readonly tail?: { readonly from: number; readonly text: string };
  /** The change the request would make to a file, when it is one that changes a file. */
  readonly change?: ChangeNote;
  /** The command the request would run, when the person was asked about it. */
  readonly command?: CommandNote;
}

/** One step of a tool during a reply, as the engine tells it. */
export type ToolStep =
  /** The change the request would make, and whether the person is asked about it now. */
  | ({
      readonly call: number;
      readonly step: 'change';
      readonly name: string;
    } & ChangeNote)
  /** The command the request would run, and whether the person is asked about it now. */
  | ({
      readonly call: number;
      readonly step: 'command';
      readonly name: string;
    } & CommandNote)
  | {
      readonly call: number;
      readonly step: 'start';
      readonly name: string;
      readonly target?: string;
    }
  /**
   * The model writes the request: that it began it, then what it will work
   * on, how many lines of a file's content are written so far, and the
   * last few of them. With
   * `written`, the model wrote it whole, and it waits for its turn to run.
   */
  | {
      readonly call: number;
      readonly step: 'writing';
      readonly name: string;
      readonly target?: string;
      readonly lines?: number;
      readonly tail?: string;
      readonly written?: true;
    }
  /**
   * The engine reads whether the person asked for what the request would do.
   * Nothing is done until it is told as started once more, and the person
   * may be asked first.
   */
  | {
      readonly call: number;
      readonly step: 'soon';
      readonly name: string;
    }
  /** The end of what a running command wrote so far, in place of what came before. */
  | {
      readonly call: number;
      readonly step: 'output';
      readonly name: string;
      readonly output: string;
    }
  | {
      readonly call: number;
      readonly step: 'end';
      readonly name: string;
      readonly state: ToolState;
      readonly summary?: string;
      readonly output?: string;
    };

/**
 * A message the person sent while the reply was written, where the model
 * read it. One the model keeps for later is `next`, and is shown with what
 * waits, not here. It is `dropped` once the model says that it is not
 * needed any more, and `taken` once it went back to the person. In a chat
 * that was opened again it is `left` when it was kept and never began.
 */
export interface SentPart {
  readonly kind: 'sent';
  /** The number it is known by in its chat. */
  readonly key: number;
  readonly text: string;
  readonly state?: 'next' | 'dropped' | 'taken' | 'left';
  /** The person asked for it back when the model had read it already. */
  readonly late?: true;
}

/**
 * A piece of a reply in which tools were used: text of the model, one tool
 * request, or a message the person sent meanwhile.
 */
export type ReplyPart =
  | { readonly kind: 'text'; readonly text: string }
  | ({ readonly kind: 'tool' } & ToolNote)
  | SentPart;

export function isSentPart(value: unknown): value is SentPart {
  const { kind, key, text, state, late } = (value ?? {}) as Record<string, unknown>;
  return (
    kind === 'sent' &&
    isAmount(key) &&
    typeof text === 'string' &&
    [undefined, 'next', 'dropped', 'taken', 'left'].includes(state as undefined) &&
    (late === undefined || late === true)
  );
}

/** The parts of a reply with a message the model read, in place of what was known of it, or last. */
export function withSent(parts: readonly ReplyPart[], sent: SentPart): readonly ReplyPart[] {
  return parts.some((part) => part.kind === 'sent' && part.key === sent.key)
    ? parts.map((part) => (part.kind === 'sent' && part.key === sent.key ? sent : part))
    : [...parts, sent];
}

/**
 * The parts of a reply with a piece of text added. Text that follows a tool
 * request begins a part of its own, so the parts stay in the order things
 * happened.
 */
export function withText(parts: readonly ReplyPart[], piece: string): readonly ReplyPart[] {
  const last = parts.at(-1);
  if (last?.kind === 'text') {
    return [...parts.slice(0, -1), { kind: 'text', text: last.text + piece }];
  }
  return [...parts, { kind: 'text', text: piece }];
}

/**
 * The parts of a reply with a step of a tool taken in. A request starts at
 * most once and ends once: a second start, and an end after the end, change
 * nothing. Only a request whose answer was being read is told as started once
 * more, when it does start. A request that is never run is told by its end alone, or after
 * the steps of its writing.
 */
export function withTool(parts: readonly ReplyPart[], step: ToolStep): readonly ReplyPart[] {
  const now = withStep(parts, step);
  if ((step.step !== 'change' && step.step !== 'command') || !step.waiting) {
    return now;
  }
  const asked = now.findIndex(
    (part) => part.kind === 'tool' && part.call === step.call && part.state === undefined,
  );
  if (asked < 0) {
    return now;
  }
  return now.map((part, at) =>
    at > asked && part.kind === 'tool' && part.draft !== undefined
      ? { ...part, behind: true }
      : part,
  );
}

function withStep(parts: readonly ReplyPart[], step: ToolStep): readonly ReplyPart[] {
  const known = parts.find((part) => part.kind === 'tool' && part.call === step.call);
  if (step.step === 'writing') {
    const told = {
      ...(step.target === undefined ? {} : { target: step.target }),
      ...(step.lines === undefined ? {} : { lines: step.lines }),
      ...(step.tail === undefined || step.lines === undefined
        ? {}
        : {
            tail: {
              from: Math.max(1, step.lines - step.tail.split('\n').length + 1),
              text: step.tail,
            },
          }),
      draft: step.written === true ? ('written' as const) : ('writing' as const),
    };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, ...told }];
    }
    // Only a request that nothing else was told of yet is still being
    // written, and one that was written whole stays so.
    if (known.kind !== 'tool' || known.draft !== 'writing') {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, ...told } : part));
  }
  if (step.step === 'soon') {
    // Like a request that was written whole and has not begun.
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, draft: 'written' }];
    }
    return known.kind !== 'tool' || known.state !== undefined
      ? parts
      : parts.map((part) => (part === known ? { ...known, draft: 'written' } : part));
  }
  // Any other step tells that the request is looked at or run: it is no
  // draft any longer, and its count of lines goes.
  if (known?.kind === 'tool' && (known.lines !== undefined || known.draft !== undefined)) {
    const written: ReplyPart = { ...known };
    delete (written as { lines?: number }).lines;
    delete (written as { draft?: string }).draft;
    delete (written as { behind?: true }).behind;
    if (step.step === 'start' && step.target !== undefined) {
      // What was told while it was written can be a part of what it works on.
      delete (written as { target?: string }).target;
    }
    return withStep(
      parts.map((part) => (part === known ? written : part)),
      step,
    );
  }
  // The change itself, or the end, takes the place of the lines being written.
  if (
    known?.kind === 'tool' &&
    known.tail !== undefined &&
    (step.step === 'change' || step.step === 'end')
  ) {
    const told: ReplyPart = { ...known };
    delete (told as { tail?: unknown }).tail;
    return withStep(
      parts.map((part) => (part === known ? told : part)),
      step,
    );
  }
  if (step.step === 'change') {
    const before = known?.kind === 'tool' ? known.change : undefined;
    const said = step.said ?? before?.said;
    const together = step.together ?? before?.together;
    const change: ChangeNote = {
      change: step.change,
      waiting: step.waiting,
      ...(together === undefined ? {} : { together }),
      ...(said === undefined ? {} : { said }),
      ...(step.reading === true ? { reading: true } : {}),
    };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, change }];
    }
    // A request that has ended is asked about no longer, whatever comes late.
    if (known.kind !== 'tool' || (known.state !== undefined && step.waiting)) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, change } : part));
  }
  if (step.step === 'command') {
    const said = step.said ?? (known?.kind === 'tool' ? known.command?.said : undefined);
    const command: CommandNote = {
      command: step.command,
      waiting: step.waiting,
      always: step.always,
      ...(step.question === undefined ? {} : { question: step.question }),
      ...(step.reading === true ? { reading: true } : {}),
      ...(step.background === true ? { background: true } : {}),
      ...(step.parts === undefined ? {} : { parts: step.parts }),
      // What the person answered stays with the command, whatever is told of it later.
      ...(said === undefined ? {} : { said }),
    };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, command }];
    }
    if (known.kind !== 'tool' || (known.state !== undefined && step.waiting)) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, command } : part));
  }
  if (step.step === 'output') {
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, output: step.output }];
    }
    // What a running command wrote is told no more once its request has ended.
    if (known.kind !== 'tool' || known.state !== undefined) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, output: step.output } : part));
  }
  // Whatever is told next of a request, the person's answer to it was read.
  if (known?.kind === 'tool' && (known.command?.reading ?? known.change?.reading) === true) {
    const read = <T extends { readonly reading?: true }>(note: T): T => {
      const without = { ...note };
      delete (without as { reading?: true }).reading;
      return without;
    };
    const { command, change } = known;
    const settled = {
      ...known,
      ...(command === undefined ? {} : { command: read(command) }),
      ...(change === undefined ? {} : { change: read(change) }),
    };
    return withStep(
      parts.map((part) => (part === known ? settled : part)),
      step,
    );
  }
  if (step.step === 'start') {
    const target = step.target === undefined ? {} : { target: step.target };
    if (known === undefined) {
      return [...parts, { kind: 'tool', call: step.call, name: step.name, ...target }];
    }
    // A request known only by its change so far learns what it works on.
    if (known.kind !== 'tool' || known.state !== undefined || known.target !== undefined) {
      return parts;
    }
    return parts.map((part) => (part === known ? { ...known, ...target } : part));
  }
  const ended = {
    state: step.state,
    ...(step.summary === undefined ? {} : { summary: step.summary }),
    ...(step.output === undefined ? {} : { output: step.output }),
  };
  if (known === undefined) {
    return [...parts, { kind: 'tool', call: step.call, name: step.name, ...ended }];
  }
  if (known.kind !== 'tool' || known.state !== undefined) {
    return parts;
  }
  // With its end, a request is asked about no longer.
  const settled = {
    ...(known.change === undefined ? {} : { change: { ...known.change, waiting: false } }),
    ...(known.command === undefined ? {} : { command: { ...known.command, waiting: false } }),
  };
  // What the command wrote so far goes: the end tells all it wrote, or nothing.
  const before: ReplyPart = { ...known };
  delete (before as { output?: string }).output;
  return parts.map((part) => (part === known ? { ...before, ...settled, ...ended } : part));
}

/** The text of a reply: its pieces of text, each set apart from the next. */
export function textOf(parts: readonly ReplyPart[]): string {
  return parts.flatMap((part) => (part.kind === 'text' ? [part.text] : [])).join('\n\n');
}

/**
 * The parts of a reply that has ended, without the requests that were only
 * ever written: the model did not write them whole, or the reply ended
 * before they were looked at. Nothing of them is kept with the chat, so a
 * chat that is opened again shows the same. Text on both sides of such a
 * request is one piece again.
 */
export function withoutDrafts(parts: readonly ReplyPart[]): readonly ReplyPart[] {
  if (!parts.some((part) => part.kind === 'tool' && part.draft !== undefined)) {
    return parts;
  }
  let kept: readonly ReplyPart[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      kept = withText(kept, part.text);
    } else if (part.kind === 'sent' || part.draft === undefined) {
      kept = [...kept, part];
    }
  }
  return kept;
}

/** Whether a reply is more than its text: a tool was asked for, or the person sent something meanwhile. */
export function usedTools(parts: readonly ReplyPart[]): boolean {
  return parts.some((part) => part.kind !== 'text');
}
