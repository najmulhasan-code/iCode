import type { ProposedCommand, TurnFile } from '@icode/protocol';
import type { CommandAnswer } from './panelProtocol';

/** A command the engine wants to run, as it asks the client about it. */
export interface CommandQuestion {
  /** The number of the tool call within its reply. */
  readonly call: number;
  /** The tool that would run it. */
  readonly name: string;
  readonly command: ProposedCommand;
  /** Whether the engine holds that the person must be asked each time. */
  readonly mustAsk: boolean;
  /**
   * What the engine read in the person's own messages: that they ask for
   * exactly this, or that they are to be asked. Left out: not read yet.
   */
  readonly wanted?: boolean | undefined;
}

/**
 * What the engine is answered about a command. `read` has it read whether
 * the person asked for this, and ask here once more. With `said`, it is not
 * accepted here, also not by a plain yes: the engine has the person's words
 * read, and runs the command only when they clearly agree to it.
 */
export type CommandDecision =
  | 'accept'
  | 'refuse'
  | 'read'
  | { readonly said: string }
  /** Of the files that would be put back, those with changes that are not saved. */
  | { readonly unsaved: readonly TurnFile[] };

/** One plain command the person allowed, as its words. */
export type AllowedCommand = readonly string[];

function same(a: AllowedCommand, b: AllowedCommand): boolean {
  return a.length === b.length && a.every((word, at) => word === b[at]);
}

/**
 * The parts of a command an answer of "always" would add to the person's
 * list, or nothing when the command can never be allowed for good. Judged
 * here as well, so that this does not rest on the engine's mark alone.
 */
export function partsToAllow(question: CommandQuestion): readonly AllowedCommand[] | undefined {
  const { toAllow, background } = question.command;
  // A command that keeps running is asked about every time, whatever the engine says of it.
  return question.mustAsk || background === true || toAllow === undefined ? undefined : toAllow;
}

/**
 * Whether a command runs without the person being asked: every part of it
 * that does more than look is on their list, word for word.
 */
export function onTheList(question: CommandQuestion, list: readonly AllowedCommand[]): boolean {
  const parts = partsToAllow(question);
  return parts?.every((part) => list.some((rule) => same(rule, part))) ?? false;
}

/**
 * Whether a command is ordinary work, which runs without a question while
 * the person lets work go on unasked. One that keeps running never is,
 * whatever the engine says of it.
 */
export function ordinaryWork(question: CommandQuestion): boolean {
  return question.command.ordinary === true && question.command.background !== true;
}

/** The commands a value of the setting holds for a folder. */
export function allowedCommandsOf(all: unknown, root: string): readonly (readonly string[])[] {
  if (typeof all !== 'object' || all === null || Array.isArray(all) || !Object.hasOwn(all, root)) {
    return [];
  }
  const list: unknown = (all as Record<string, unknown>)[root];
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter(
    (part): part is string[] =>
      Array.isArray(part) && part.length > 0 && part.every((word) => typeof word === 'string'),
  );
}

/** The value of the setting with commands added for a folder, each once. */
export function withAllowedCommands(
  all: unknown,
  root: string,
  parts: readonly (readonly string[])[],
): Record<string, unknown> {
  const kept =
    typeof all === 'object' && all !== null && !Array.isArray(all)
      ? (all as Record<string, unknown>)
      : {};
  const list = allowedCommandsOf(kept, root).map((part) => [...part]);
  for (const part of parts) {
    if (!list.some((one) => one.length === part.length && one.every((w, at) => w === part[at]))) {
      list.push([...part]);
    }
  }
  return { ...kept, [root]: list };
}

/**
 * One allowed command as the person reads it: its words with a space
 * between, and quotes around a word that is empty or holds more than plain
 * characters, so that two different commands never read the same.
 */
export function partWords(part: AllowedCommand): string {
  return part.map((word) => (/^[A-Za-z0-9_\-./:=@+,]+$/.test(word) ? word : `"${word}"`)).join(' ');
}

/** The message the person wrote as their answer, when what was said is one. */
export function typedOf(answer: unknown): string | undefined {
  if (typeof answer !== 'object' || answer === null) {
    return undefined;
  }
  const { typed } = answer as { readonly typed?: unknown };
  return typeof typed === 'string' ? typed : undefined;
}

/** What the decisions need from the person's settings and the panel. */
export interface CommandDecisionDependencies {
  /** The commands the person allowed for a folder, as they are now. */
  readonly allowed: (root: string) => readonly AllowedCommand[];
  /** Adds commands to the person's list for a folder. */
  readonly allow: (root: string, parts: readonly AllowedCommand[]) => void;
  /** Whether the person lets work go on unasked, as they have it set now. */
  readonly unasked: () => boolean;
  /** Whether a file is open in the editor with changes that are not saved. */
  readonly unsaved: (root: string, path: string) => boolean;
  /**
   * Asks the person about a command. `answer` is called with what they
   * said: `{ typed }` with the message they wrote, which goes to the engine
   * as it is. Anything else said that is none of the answers
   * counts as a refusal. Returns the way to take the question away from
   * them, which is called at most once, when the turn ended before they
   * answered. Only the first answer to a question counts. One command is
   * asked about at a time: the next is shown once the one before is answered.
   */
  readonly showPerson: (question: CommandQuestion, answer: (answer: unknown) => void) => () => void;
}

/**
 * Decides for one turn of a chat what the engine is answered about each
 * command. Its user makes one for every turn and calls `end` on every way
 * the turn ends. A command runs without a question when it is on the
 * person's list, or when it is ordinary work and the person lets work go
 * on unasked: both are read each time. While work goes on unasked, one that
 * the engine read in their own messages runs too: what they asked for is not
 * asked about again. Any other is shown to them.
 */
export class TurnCommandDecisions {
  readonly #dependencies: CommandDecisionDependencies;
  readonly #waiting = new Set<() => void>();
  /** Whether the person is asked about a command now. */
  #asking = false;
  /** The commands that wait for their question, the oldest first. */
  readonly #next: (() => void)[] = [];
  #ended = false;

  constructor(dependencies: CommandDecisionDependencies) {
    this.#dependencies = dependencies;
  }

  /** What the engine is answered about a command. */
  async decide(question: CommandQuestion): Promise<CommandDecision> {
    const { allowed, allow, unasked, unsaved } = this.#dependencies;
    const { root, restores } = question.command;
    if (this.#ended) {
      return 'refuse';
    }
    /** Of the files that would be put back, those the editor would go on showing unsaved over it. */
    const notSaved = (): readonly TurnFile[] =>
      restores?.filter((file) => unsaved(file.root, file.path)) ?? [];
    const open = notSaved();
    if (open.length > 0) {
      return { unsaved: open };
    }
    if (onTheList(question, allowed(root)) || (ordinaryWork(question) && unasked())) {
      return 'accept';
    }
    if (question.wanted !== false && unasked()) {
      return question.wanted === true ? 'accept' : 'read';
    }
    // One question at a time, the oldest first: an answer the person types
    // is then the answer to the one question they see.
    if (this.#asking) {
      await new Promise<void>((resolve) => {
        this.#next.push(resolve);
      });
    }
    this.#asking = true;
    if (this.#hasEnded()) {
      this.#askNext();
      return 'refuse';
    }
    let said: CommandAnswer | { readonly said: string };
    try {
      said = await this.#ask(question);
    } finally {
      // Also when the question could not be shown: the commands behind it must not wait for ever.
      this.#askNext();
    }
    if (this.#hasEnded() || said === 'refuse') {
      return 'refuse';
    }
    // Looked at again: the person may have typed into a file while they were asked.
    const now = notSaved();
    if (now.length > 0) {
      return { unsaved: now };
    }
    if (typeof said === 'object') {
      return said;
    }
    if (said === 'always') {
      // A command that can never be allowed for good runs this once.
      const parts = partsToAllow(question);
      if (parts !== undefined && parts.length > 0) {
        allow(root, parts);
      }
    }
    return 'accept';
  }

  /** Shows one question to the person and waits for what they say, or for the end of the turn. */
  #ask(question: CommandQuestion): Promise<CommandAnswer | { readonly said: string }> {
    const { showPerson } = this.#dependencies;
    return new Promise<CommandAnswer | { readonly said: string }>((resolve) => {
      let open = true;
      const taking: { stop?: () => void } = {};
      const end = (): void => {
        // The turn ended first: the question is answered in their place and taken away.
        if (!open) {
          return;
        }
        open = false;
        this.#waiting.delete(end);
        resolve('refuse');
        try {
          taking.stop?.();
        } catch {
          // The panel may be gone. The answer stands.
        }
      };
      this.#waiting.add(end);
      taking.stop = showPerson(question, (answer) => {
        // Only the first answer counts.
        if (!open) {
          return;
        }
        open = false;
        this.#waiting.delete(end);
        // What they wrote is the engine's to read, whatever it is.
        const typed = typedOf(answer);
        if (typed !== undefined) {
          resolve({ said: typed });
        } else {
          resolve(answer === 'accept' || answer === 'always' ? answer : 'refuse');
        }
      });
    });
  }

  /** The question is answered: the command that waited longest is asked about next. */
  #askNext(): void {
    const next = this.#next.shift();
    if (next === undefined) {
      this.#asking = false;
    } else {
      next();
    }
  }

  /** Read through a method because it changes while `decide` waits. */
  #hasEnded(): boolean {
    return this.#ended;
  }

  /** Says that the turn has ended or was stopped: no command is accepted for it any more. */
  end(): void {
    this.#ended = true;
    for (const end of [...this.#waiting]) {
      end();
    }
    // The commands that wait for their question are let go: each finds the turn ended.
    for (const next of this.#next.splice(0)) {
      next();
    }
  }
}
