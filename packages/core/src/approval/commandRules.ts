import {
  CHANGING,
  type CommandShell,
  type CommandWords,
  MOVING,
  commandLine,
  first,
} from './commandLine.js';
import { dangerous } from './dangerousCommands.js';
import { type ProgramTrust, deletedBy, handedPaths, pathsLookedAt } from './lookingCommands.js';
import { alwaysAsked } from './ordinaryCommands.js';

// Decides whether a command may run without the person being asked: only
// when it can be read with certainty as a row of plain commands, and every
// one of them is either a command that only looks, or one the person has
// allowed word for word.

function same(a: CommandWords, b: CommandWords): boolean {
  return a.length === b.length && a.every((word, at) => word === b[at]);
}

/**
 * What is decided about a command. `run`: every part only looks or is
 * allowed. `ask`: the person is shown it; `toAllow` holds the parts that an
 * answer of "always" would add to their list. `ask` without `toAllow`: it
 * can be run once and never be allowed for good, because the command could
 * not be read with certainty, a part of it changes where or how the other
 * parts run, or a part of it is on the danger list.
 */
export type CommandDecision =
  | { readonly decision: 'run' }
  | {
      readonly decision: 'ask';
      readonly toAllow?: readonly CommandWords[];
      /**
       * The command is ordinary work, such as a test or a build: a client
       * whose person lets work go on unasked may run it without a question.
       * Not so when it could not be read with certainty, or a part of it is
       * on the danger list, changes how the rest runs, moves out of the
       * folder, fetches packages, or is given its code as text.
       */
      readonly ordinary: boolean;
    };

export interface LookingLimits {
  /** Whether a path, as a part gives it, may be read. */
  readonly readable: (path: string) => boolean;
  /** Whether a program found on the search path may count as one that only looks. */
  readonly programs: ProgramTrust;
  /** Whether a file is the agent's own work, unchanged, and comes back with an undo. None, when left out. */
  readonly own?: (path: string) => boolean;
}

/**
 * Decides about a command from the person's list: the plain commands they
 * allowed, each word for word. A part that only looks counts as such only
 * when every path it reads may be read.
 */
export function decideCommand(
  command: string,
  shell: CommandShell,
  allowed: readonly CommandWords[],
  limits: LookingLimits = { readable: () => true, programs: () => true },
): CommandDecision {
  const line = commandLine(command, shell);
  if (line === undefined) {
    return { decision: 'ask', ordinary: false };
  }
  const { parts } = line;
  const read = pathsLookedAt(line, shell, limits.programs);
  const toAllow: CommandWords[] = [];
  let looking = true;
  let ordinary = true;
  // What ran before could have put a file of the person in the place of one of the agent's.
  let untouched = !parts.some((part) => MOVING.has(first(part)));
  for (const [at, part] of parts.entries()) {
    const looks = read[at]?.every(limits.readable) ?? false;
    looking &&= looks;
    const own = untouched && deletedBy(part, shell)?.every((path) => limits.own?.(path)) === true;
    untouched &&= looks || own;
    ordinary &&= looks || own || !alwaysAsked(part, shell);
    const known = looks || allowed.some((rule) => same(rule, part));
    if (!known && !toAllow.some((other) => same(other, part))) {
      toAllow.push(part);
    }
  }
  // What the person allowed, they allowed for the folder of the project:
  // after a move, only a command that looks runs without a question.
  if (!looking && parts.some((part) => MOVING.has(first(part)))) {
    return { decision: 'ask', ordinary };
  }
  // A part on the danger list is asked about even when the person's list holds it. So is one that
  // is handed the files it reads: allowed for good, it would read whatever a later command hands it.
  if (
    parts.some((part, at) => dangerous(part) || (!read[at] && handedPaths(line, at, shell))) ||
    toAllow.some((part) => CHANGING.has(first(part)) || (part[0] ?? '').includes('='))
  ) {
    return { decision: 'ask', ordinary };
  }
  return toAllow.length === 0 ? { decision: 'run' } : { decision: 'ask', toAllow, ordinary };
}
