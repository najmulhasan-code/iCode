// Decides whether a command may run without the person being asked: only
// when it can be read with certainty as a row of plain commands, and every
// one of them is either a command that only looks, or one the person has
// allowed word for word.
//
// Reading a command is strict on purpose. A shell gives many characters a
// meaning of their own: a dollar sign, a backtick, a bracket, an angle, a
// star. A command that holds any of them outside what is listed here is not
// read at all, and so is always shown to the person. That refuses many
// harmless commands, and lets no command through whose parts were misread.

/** The shell a command is written for: the one the system starts for a command line. */
export type CommandShell = 'posix' | 'cmd';

/** The shell this system starts for a command line. */
export function systemShell(platform: string = process.platform): CommandShell {
  return platform === 'win32' ? 'cmd' : 'posix';
}

/** One plain command: the program and its arguments, as the shell would pass them on. */
export type CommandWords = readonly string[];

/** Characters a word may hold outside quotes: none of them means anything to either shell. */
const PLAIN = /^[A-Za-z0-9_\-./:=@+,]$/;

/** What a quoted stretch may hold besides: a space, and marks of plain writing. */
const QUOTED = /^[A-Za-z0-9_\-./:=@+, #?*[\]{}()<>;|&']$/;

/**
 * The plain commands a command line is made of, in order, or undefined when
 * it cannot be read with certainty. The parts are joined by `&&`, `||` and
 * `|`, and by `;` in a POSIX shell or `&` in the Windows shell.
 */
export function commandParts(
  command: string,
  shell: CommandShell,
): readonly CommandWords[] | undefined {
  const parts: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = (): void => {
    if (word !== undefined) {
      words.push(word);
      word = undefined;
    }
  };
  const endPart = (): boolean => {
    endWord();
    if (words.length === 0) {
      return false;
    }
    parts.push(words);
    words = [];
    return true;
  };
  for (let at = 0; at < command.length; at += 1) {
    const char = command.charAt(at);
    const next = command.charAt(at + 1);
    if (char === ' ' || char === '\t') {
      endWord();
    } else if (char === '"' || (char === "'" && shell === 'posix')) {
      const close = command.indexOf(char, at + 1);
      if (close < 0) {
        return undefined;
      }
      const inside = command.slice(at + 1, close);
      for (const one of inside) {
        // A quote of the other kind is plain text only where the shell has two kinds.
        if (!QUOTED.test(one) || (one === "'" && shell === 'cmd')) {
          return undefined;
        }
      }
      word = (word ?? '') + inside;
      at = close;
    } else if ((char === '&' && next === '&') || (char === '|' && next === '|')) {
      if (!endPart()) {
        return undefined;
      }
      at += 1;
    } else if (
      char === '|' ||
      (char === ';' && shell === 'posix') ||
      (char === '&' && shell === 'cmd')
    ) {
      if (!endPart()) {
        return undefined;
      }
    } else if (PLAIN.test(char) || (char === '\\' && shell === 'cmd')) {
      word = (word ?? '') + char;
    } else {
      return undefined;
    }
  }
  // A command line does not end on a joining sign, and is not empty.
  return endPart() ? parts : undefined;
}

/**
 * A path that stays inside the folder the command runs in, and is no
 * option. A comma or an equals sign is refused as well: the Windows shell
 * reads them as a gap between two arguments of its own commands.
 */
function inside(word: string): boolean {
  return (
    word !== '' &&
    !word.startsWith('-') &&
    !word.startsWith('/') &&
    !word.startsWith('\\') &&
    !/[:,=]/.test(word) &&
    !word.split(/[\\/]/).includes('..')
  );
}

const among =
  (...allowed: string[]) =>
  (word: string): boolean =>
    allowed.includes(word);

const either =
  (...tests: ((word: string) => boolean)[]) =>
  (word: string): boolean =>
    tests.some((test) => test(word));

/**
 * The commands that only look, each with the arguments it may have. A
 * command is on this list only when no argument it may have writes a file,
 * starts a program of the project, or reaches outside the folder.
 */
const LOOKING: readonly (readonly [readonly string[], (word: string) => boolean])[] = [
  [['git', 'status'], among('-s', '--short', '-b', '--branch')],
  [
    ['git', 'diff'],
    either(among('--stat', '--staged', '--cached', '--name-only', '--name-status'), inside),
  ],
  [
    ['git', 'log'],
    either(among('--oneline', '--stat', '--graph'), (word) => /^-\d{1,4}$/.test(word)),
  ],
  [['git', 'branch'], among('--show-current')],
  [['ls'], either(among('-l', '-a', '-la', '-al'), inside)],
  [['dir'], inside],
  [['pwd'], () => false],
  // Moving into a folder below changes nothing, and the next part runs there.
  [['cd'], inside],
];

/** Whether a plain command only looks: it is on the fixed list, with arguments the list allows. */
export function onlyLooks(words: CommandWords): boolean {
  return LOOKING.some(
    ([start, allowed]) =>
      start.every((word, at) => words[at] === word) && words.slice(start.length).every(allowed),
  );
}

function same(a: CommandWords, b: CommandWords): boolean {
  return a.length === b.length && a.every((word, at) => word === b[at]);
}

/**
 * What is decided about a command. `run`: every part only looks or is
 * allowed. `ask`: the person is shown it; `toAllow` holds the parts that an
 * answer of "always" would add to their list. `ask` without `toAllow`: the
 * command could not be read with certainty, so it can be run once and
 * never be allowed for good.
 */
export type CommandDecision =
  | { readonly decision: 'run' }
  | { readonly decision: 'ask'; readonly toAllow?: readonly CommandWords[] };

/**
 * Decides about a command from the person's list: the plain commands they
 * allowed, each word for word.
 */
export function decideCommand(
  command: string,
  shell: CommandShell,
  allowed: readonly CommandWords[],
): CommandDecision {
  const parts = commandParts(command, shell);
  if (parts === undefined) {
    return { decision: 'ask' };
  }
  const toAllow: CommandWords[] = [];
  for (const part of parts) {
    const known = onlyLooks(part) || allowed.some((rule) => same(rule, part));
    if (!known && !toAllow.some((other) => same(other, part))) {
      toAllow.push(part);
    }
  }
  return toAllow.length === 0 ? { decision: 'run' } : { decision: 'ask', toAllow };
}
