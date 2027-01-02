// Reads a command line into the plain commands it is made of.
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

export type CommandShell = 'posix' | 'cmd' | 'powershell';

/** One plain command: the program and its arguments, as the shell would pass them on. */
export type CommandWords = readonly string[];

/** Characters a word may hold outside quotes: none of them means anything to these shells. */
const PLAIN = /^[A-Za-z0-9_\-./:=@+,]$/;

/** What a quoted stretch may hold besides: a space, and marks of plain writing. */
const QUOTED = /^[A-Za-z0-9_\-./:=@+, #?*[\]{}()<>;|&']$/;

export interface CommandLine {
  readonly parts: readonly CommandWords[];
  /** The places of the parts that are handed what the part before them wrote. */
  readonly piped: ReadonlySet<number>;
}

/** How Windows PowerShell, which has no `&&`, runs what follows only when the part before it worked. */
const WHEN_IT_WORKED = /^;\s*if\s*\(\$\?\)\s*\{/i;

/**
 * Undefined when the command cannot be read with certainty. The parts are
 * joined by `&&`, `||` and `|`, by `;` in a POSIX shell or PowerShell, and by
 * `&` in the Windows shell. In PowerShell `a; if ($?) { b }` is read as well.
 */
export function commandLine(command: string, shell: CommandShell): CommandLine | undefined {
  const parts: string[][] = [];
  const piped = new Set<number>();
  let words: string[] = [];
  let word: string | undefined;
  /** How many braces of `WHEN_IT_WORKED` are open. */
  let open = 0;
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
    const worked =
      shell === 'powershell' && char === ';' ? WHEN_IT_WORKED.exec(command.slice(at)) : null;
    if (worked !== null) {
      if (!endPart()) {
        return undefined;
      }
      open += 1;
      at += worked[0].length - 1;
    } else if (char === '}' && open > 0) {
      // Nothing but more closing may follow it, so that no word after it is misread.
      const closing = /^[}\s]*$/.exec(command.slice(at))?.[0];
      if (closing?.replace(/\s/g, '').length !== open) {
        return undefined;
      }
      open = 0;
      break;
    } else if (char === ' ' || char === '\t') {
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
      if (char === '|') {
        piped.add(parts.length);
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
  if (!endPart() || open > 0) {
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
  return { parts, piped };
}

function wordEnds(command: string, at: number): boolean {
  const next = command.charAt(at);
  const pair = command.slice(at, at + 2);
  return (
    next === '' || next === ' ' || next === '\t' || next === ';' || next === '|' || pair === '&&'
  );
}

/** Commands that move the parts after them to another folder. */
export const MOVING = new Set([
  ...['cd', 'chdir', 'pushd', 'popd', 'cd..', 'cd\\'],
  ...['set-location', 'sl', 'push-location', 'pop-location'],
]);

/**
 * Words of a shell that change what the parts after them mean, or that run
 * what follows them in a way of their own. A part that starts with one is
 * never allowed for good.
 */
export const CHANGING = new Set([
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
export function first(part: CommandWords): string {
  const word = (part[0] ?? '').toLowerCase();
  const name = word.slice(word.lastIndexOf('\\') + 1);
  return MOVING.has(word) || CHANGING.has(word) || name === '' ? word : name;
}
