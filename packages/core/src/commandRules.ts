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
//
// PowerShell is read as strictly. It gives a meaning of its own to a dollar
// sign and a backtick, also inside double quotes, and to an at sign; it
// reads a quote at the start of a command as text, not as a program; a
// quote written twice inside quotes stands for one quote; text against a
// quote can be an argument of its own; and Windows PowerShell splits a word
// that starts with a dash at a dot or a colon. Each of these is refused.

/** The shell a command is written for. */
export type CommandShell = 'posix' | 'cmd' | 'powershell';

/** The shell this system starts for a command line of its own. */
export function systemShell(platform: string = process.platform): 'posix' | 'cmd' {
  return platform === 'win32' ? 'cmd' : 'posix';
}

/** One plain command: the program and its arguments, as the shell would pass them on. */
export type CommandWords = readonly string[];

/** Characters a word may hold outside quotes: none of them means anything to these shells. */
const PLAIN = /^[A-Za-z0-9_\-./:=@+,]$/;

/** What a quoted stretch may hold besides: a space, and marks of plain writing. */
const QUOTED = /^[A-Za-z0-9_\-./:=@+, #?*[\]{}()<>;|&']$/;

/**
 * The plain commands a command line is made of, in order, or undefined when
 * it cannot be read with certainty. The parts are joined by `&&`, `||` and
 * `|`, by `;` in a POSIX shell or PowerShell, and by `&` in the Windows shell.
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
    } else if (char === '"' || (char === "'" && shell !== 'cmd')) {
      const close = command.indexOf(char, at + 1);
      // The Windows shell does not take a quoted name for a command of its
      // own: it looks for a program of that name. PowerShell reads it as
      // text to show. In PowerShell two quotes in a row stand for one.
      if (
        close < 0 ||
        (shell !== 'posix' && words.length === 0) ||
        (shell === 'powershell' && (word !== undefined || !wordEnds(command, close + 1)))
      ) {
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
      (char === ';' && shell !== 'cmd') ||
      (char === '&' && shell === 'cmd')
    ) {
      if (!endPart()) {
        return undefined;
      }
    } else if (
      // In PowerShell an at sign passes on the values of a variable.
      (PLAIN.test(char) && !(shell === 'powershell' && char === '@')) ||
      (char === '\\' && shell !== 'posix')
    ) {
      word = (word ?? '') + char;
    } else {
      return undefined;
    }
  }
  // A command line does not end on a joining sign, and is not empty.
  if (!endPart()) {
    return undefined;
  }
  if (
    shell === 'powershell' &&
    parts.some((part) => part.some((one) => one.startsWith('-') && /[.:]/.test(one)))
  ) {
    return undefined;
  }
  // zsh puts the path of a program in place of a word that starts with an
  // equals sign. A quoted one would not be, but the quotes are gone here.
  if (shell === 'posix' && parts.some((part) => part.some((one) => one.startsWith('=')))) {
    return undefined;
  }
  return parts;
}

/** Whether a word ends at a place in a PowerShell command: at its end, a gap, or a joining sign. */
function wordEnds(command: string, at: number): boolean {
  const next = command.charAt(at);
  const pair = command.slice(at, at + 2);
  return (
    next === '' || next === ' ' || next === '\t' || next === ';' || next === '|' || pair === '&&'
  );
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
 * The commands that only look, each with the arguments it may have, and
 * how many when that is fixed. A command is on this list only when no
 * argument it may have writes a file, starts a program of the project, or
 * reaches outside the folder. No command of git is on it: git runs
 * programs that the settings of a repository name, also to show a status.
 */
const LOOKING: readonly (readonly [string, (word: string) => boolean, number?])[] = [
  ['ls', either(among('-l', '-a', '-la', '-al'), inside)],
  ['dir', inside],
  ['pwd', () => false],
  // Into one folder below. Without a folder, a POSIX shell moves to the home folder.
  ['cd', inside, 1],
];

/** Whether a plain command only looks: it is on the fixed list, with arguments the list allows. */
export function onlyLooks(words: CommandWords): boolean {
  const rest = words.slice(1);
  return LOOKING.some(
    ([name, allowed, count]) =>
      words[0] === name && (count === undefined || rest.length === count) && rest.every(allowed),
  );
}

/** Commands that move the parts after them to another folder. */
const MOVING = new Set([
  ...['cd', 'chdir', 'pushd', 'popd', 'cd..', 'cd\\'],
  ...['set-location', 'sl', 'push-location', 'pop-location'],
]);

/**
 * Words of a shell that change what the parts after them mean, or that run
 * what follows them in a way of their own. A part that starts with one is
 * never allowed for good.
 */
const CHANGING = new Set([
  ...['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac'],
  ...['in', 'function', 'time', 'exec', 'eval', 'command', 'builtin', 'export', 'set', 'unset'],
  ...['alias', 'unalias', 'source', '.', ':', 'trap', 'readonly', 'local', 'declare', 'typeset'],
  ...['hash', 'enable', 'path', 'call', 'start', 'setlocal', 'endlocal', 'goto', 'rem'],
  // PowerShell's own.
  ...['filter', 'foreach', 'switch', 'try', 'param', 'data', 'using', 'class', 'enum'],
  ...['invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'saps'],
  ...['start-job', 'sajb', 'set-alias', 'sal', 'new-alias', 'nal', 'import-alias', 'ipal'],
  ...['set-variable', 'sv', 'new-variable', 'nv', 'set-item', 'si', 'new-psdrive', 'ndr'],
  ...['import-module', 'ipmo', 'add-type', 'set-psdebug', 'set-strictmode'],
  // Of bash and zsh.
  ...['noglob', 'nocorrect', '-', 'repeat', 'select', 'coproc', 'emulate', 'setopt'],
  ...['unsetopt', 'autoload', 'zmodload', 'fc', 'r', 'shopt', 'let', 'disable'],
  // They can give a variable such as PATH a value of their own.
  ...['printf', 'print', 'read', 'getopts', 'mapfile', 'readarray', 'vared', 'zparseopts'],
  ...['integer', 'float'],
]);

/**
 * The first word of a part as a shell compares it: the Windows shell and
 * PowerShell ignore case, and PowerShell finds a command also by the name
 * of its module before a backslash.
 */
function first(part: CommandWords): string {
  const word = (part[0] ?? '').toLowerCase();
  const name = word.slice(word.lastIndexOf('\\') + 1);
  return MOVING.has(word) || CHANGING.has(word) || name === '' ? word : name;
}

function same(a: CommandWords, b: CommandWords): boolean {
  return a.length === b.length && a.every((word, at) => word === b[at]);
}

/**
 * What is decided about a command. `run`: every part only looks or is
 * allowed. `ask`: the person is shown it; `toAllow` holds the parts that an
 * answer of "always" would add to their list. `ask` without `toAllow`: it
 * can be run once and never be allowed for good, because the command could
 * not be read with certainty, or a part of it changes where or how the
 * other parts run.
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
  let looking = true;
  for (const part of parts) {
    const looks = onlyLooks(part);
    looking &&= looks;
    const known = looks || allowed.some((rule) => same(rule, part));
    if (!known && !toAllow.some((other) => same(other, part))) {
      toAllow.push(part);
    }
  }
  // What the person allowed, they allowed for the folder of the project:
  // after a move, only a command that looks runs without a question.
  if (!looking && parts.some((part) => MOVING.has(first(part)))) {
    return { decision: 'ask' };
  }
  if (toAllow.some((part) => CHANGING.has(first(part)) || (part[0] ?? '').includes('='))) {
    return { decision: 'ask' };
  }
  return toAllow.length === 0 ? { decision: 'run' } : { decision: 'ask', toAllow };
}
