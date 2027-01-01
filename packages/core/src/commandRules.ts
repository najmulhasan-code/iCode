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

/** One plain command: the program and its arguments, as the shell would pass them on. */
export type CommandWords = readonly string[];

/** Characters a word may hold outside quotes: none of them means anything to these shells. */
const PLAIN = /^[A-Za-z0-9_\-./:=@+,]$/;

/** What a quoted stretch may hold besides: a space, and marks of plain writing. */
const QUOTED = /^[A-Za-z0-9_\-./:=@+, #?*[\]{}()<>;|&']$/;

/** The plain commands a command line is made of, in order. */
export interface CommandLine {
  readonly parts: readonly CommandWords[];
  /** The places of the parts that are handed what the part before them wrote. */
  readonly piped: ReadonlySet<number>;
}

/**
 * The plain commands a command line is made of, in order, or undefined when
 * it cannot be read with certainty. The parts are joined by `&&`, `||` and
 * `|`, by `;` in a POSIX shell or PowerShell, and by `&` in the Windows shell.
 */
export function commandLine(command: string, shell: CommandShell): CommandLine | undefined {
  const parts: string[][] = [];
  const piped = new Set<number>();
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
  return { parts, piped };
}

/** Whether a word ends at a place in a PowerShell command: at its end, a gap, or a joining sign. */
function wordEnds(command: string, at: number): boolean {
  const next = command.charAt(at);
  const pair = command.slice(at, at + 2);
  return (
    next === '' || next === ' ' || next === '\t' || next === ';' || next === '|' || pair === '&&'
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

/**
 * A path that stays inside the folder the command runs in, and is no
 * option, nor an old form of one with a plus. A comma or an equals sign is refused as well: the Windows shell
 * reads them as a gap between two arguments of its own commands. A colon
 * names a drive, or a store of PowerShell that is no folder. A star, a
 * question mark or a bracket can stand for other names: the Windows shell
 * and PowerShell fill them in, also inside quotes.
 */
function inside(word: string): boolean {
  return (
    word !== '' &&
    !word.startsWith('-') &&
    !word.startsWith('+') &&
    !word.startsWith('/') &&
    !word.startsWith('\\') &&
    !/[:,=*?[\]]/.test(word) &&
    !word.split(/[\\/]/).includes('..')
  );
}

/** What the value of an option may be. A name is text without a folder in it. */
type Value = 'number' | 'text' | 'name' | 'path';

/**
 * How a command that only looks may be written. Any option not named here
 * makes it a command that is asked about.
 */
interface Looking {
  /** Options that stand alone. */
  readonly flags?: RegExp;
  /** Options followed by a value, and what the value may be. */
  readonly valued?: Readonly<Record<string, Value>>;
  /** The first word that is no option is a pattern, unless an option named `pattern` gave one. */
  readonly pattern?: string;
  /** Words that are no option: paths, text to show, or nothing. */
  readonly rest: 'paths' | 'text' | 'none';
  /** Exactly this many paths. */
  readonly exactly?: number;
  /** A program found on the search path, not a command of the shell itself. */
  readonly program?: boolean;
}

/**
 * The commands that only look, for each shell, by name. A command is here
 * only when nothing it may be given writes a file, starts another program,
 * waits for ever, or reads a file it was not given by name: a search
 * through a whole folder is left to the search tool, which leaves secrets
 * out. No command of git is here: git runs programs that the settings of a
 * repository name, also to show a status. The Windows shell finds a program
 * in the folder it runs in before the system's own, so only its own
 * commands are here. The names of the Windows shell and PowerShell, and
 * the options of PowerShell, are compared without regard to case.
 */
const LOOKING: Readonly<Record<CommandShell, Readonly<Record<string, Looking>>>> = {
  posix: {
    ls: { flags: /^-[1aAlhFtrS]+$/, rest: 'paths', program: true },
    pwd: { rest: 'none' },
    // Into one folder below. Without a folder, a POSIX shell moves to the home folder.
    cd: { rest: 'paths', exactly: 1 },
    cat: { flags: /^-n$/, rest: 'paths', program: true },
    head: { valued: { '-n': 'number' }, rest: 'paths', program: true },
    tail: { valued: { '-n': 'number' }, rest: 'paths', program: true },
    grep: {
      flags: /^-[inclLvwxFEoHhsq]+$/,
      valued: { '-e': 'text', '-m': 'number', '-A': 'number', '-B': 'number', '-C': 'number' },
      pattern: '-e',
      rest: 'paths',
      program: true,
    },
    wc: { flags: /^-[lwcm]+$/, rest: 'paths', program: true },
    echo: { rest: 'text' },
  },
  cmd: {
    dir: { flags: /^\/[bw]$/, rest: 'paths' },
    cd: { rest: 'paths', exactly: 1 },
    chdir: { rest: 'paths', exactly: 1 },
    type: { rest: 'paths' },
    echo: { rest: 'text' },
  },
  powershell: {
    ...named(['get-childitem', 'gci', 'ls', 'dir'], {
      flags: /^-(force|name|file|directory)$/,
      valued: { '-filter': 'name' },
      rest: 'paths',
    }),
    ...named(['get-location', 'pwd', 'gl'], { rest: 'none' }),
    // Without a folder, PowerShell 7 moves to the home folder.
    ...named(['set-location', 'cd', 'sl', 'chdir'], { rest: 'paths', exactly: 1 }),
    ...named(['get-content', 'gc', 'cat', 'type'], {
      flags: /^-raw$/,
      valued: { '-totalcount': 'number', '-first': 'number', '-head': 'number', '-tail': 'number' },
      rest: 'paths',
    }),
    ...named(['select-string', 'sls'], {
      flags: /^-(simplematch|casesensitive|notmatch|list|quiet)$/,
      valued: { '-pattern': 'text', '-path': 'path', '-context': 'number' },
      pattern: '-pattern',
      rest: 'paths',
    }),
    ...named(['measure-object', 'measure'], { flags: /^-(line|word|character)$/, rest: 'none' }),
    ...named(['write-output', 'echo'], { rest: 'text' }),
  },
};

function named(names: readonly string[], looking: Looking): Record<string, Looking> {
  return Object.fromEntries(names.map((name) => [name, looking]));
}

/** Whether a program found on the search path may count as one that only looks. */
export type ProgramTrust = (name: string) => boolean;

/** The name of the program a command that only looks would be found by on the search path, or nothing. */
export function programOf(words: CommandWords, shell: CommandShell): string | undefined {
  const name = words[0] ?? '';
  return shell === 'posix' && Object.hasOwn(LOOKING.posix, name) && LOOKING.posix[name]?.program
    ? name
    : undefined;
}

/**
 * The paths a plain command reads, when it is one that only looks, as they
 * are written; or undefined when it does more than look. `programs` tells
 * whether a program found on the search path may count: it may not when
 * the search path could lead to a program of the project.
 */
export function lookedAt(
  words: CommandWords,
  shell: CommandShell,
  programs: ProgramTrust = () => true,
): readonly string[] | undefined {
  const fold = shell !== 'posix';
  const name = words[0] ?? '';
  const looking = Object.hasOwn(LOOKING[shell], fold ? name.toLowerCase() : name)
    ? LOOKING[shell][fold ? name.toLowerCase() : name]
    : undefined;
  if (looking === undefined || (looking.program === true && !programs(name))) {
    return undefined;
  }
  // PowerShell takes an option in any case. The Windows shell's are short and are compared so too.
  const option = (word: string): string => (fold ? word.toLowerCase() : word);
  const paths: string[] = [];
  const others: string[] = [];
  let patternGiven = false;
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at] ?? '';
    const kind =
      looking.valued !== undefined && Object.hasOwn(looking.valued, option(word))
        ? looking.valued[option(word)]
        : undefined;
    if (kind !== undefined) {
      const value = words[at + 1];
      at += 1;
      if (
        value === undefined ||
        (kind === 'number' && !/^\+?[0-9]+$/.test(value)) ||
        (kind === 'path' && !inside(value)) ||
        ((kind === 'text' || kind === 'name') && value.startsWith('-')) ||
        (kind === 'name' && /[\\/]/.test(value))
      ) {
        return undefined;
      }
      if (kind === 'path') {
        paths.push(value);
      }
      patternGiven ||= option(word) === looking.pattern;
    } else if (looking.flags?.test(option(word)) === true) {
      // An option that stands alone.
    } else if (word.startsWith('-') || (shell === 'cmd' && word.startsWith('/'))) {
      return undefined;
    } else {
      others.push(word);
    }
  }
  // The pattern of a search comes first among the other words, unless an option gave it.
  const rest = looking.pattern !== undefined && !patternGiven ? others.slice(1) : others;
  if (looking.pattern !== undefined && !patternGiven && others.length === 0) {
    return undefined;
  }
  if (looking.rest === 'none') {
    return rest.length === 0 ? paths : undefined;
  }
  if (looking.rest === 'text') {
    return paths;
  }
  // The Windows shell reads a slash inside a word as the start of an option of its own command.
  if (
    !rest.every((word) => inside(word) && !(shell === 'cmd' && word.includes('/'))) ||
    (looking.exactly !== undefined && rest.length !== looking.exactly)
  ) {
    return undefined;
  }
  return [...paths, ...rest];
}

/** Commands of PowerShell that hand on files, which a search after them then opens. */
const LISTING = new Set(['get-childitem', 'gci', 'ls', 'dir']);

/** Commands of PowerShell that take the paths to read from what is piped to them. */
const TAKES_PATHS = new Set([...LISTING, 'get-content', 'gc', 'cat', 'type']);

/**
 * Whether a part of a PowerShell command may be handed the paths it reads
 * by the parts before it, so that they cannot be told from how the command
 * is written. A search takes text as well: it opens files
 * only when a listing stands before it.
 */
function handedPaths({ parts, piped }: CommandLine, at: number, shell: CommandShell): boolean {
  if (shell !== 'powershell' || !piped.has(at)) {
    return false;
  }
  const name = first(parts[at] ?? []);
  if (name !== 'select-string' && name !== 'sls') {
    return TAKES_PATHS.has(name);
  }
  for (let before = at; piped.has(before); before -= 1) {
    if (LISTING.has(first(parts[before - 1] ?? []))) {
      return true;
    }
  }
  return false;
}

/** The most folders a path of one command is judged from. */
const MOST_FOLDERS = 16;

/**
 * For each part of a command, the paths it reads when it only looks, or
 * undefined when it does more. A path is given from every folder the
 * moves before it may have left the command in: a move can fail, and the
 * parts after it run all the same when they are joined by `;` or `||`.
 */
export function pathsLookedAt(
  line: CommandLine,
  shell: CommandShell,
  programs: ProgramTrust = () => true,
): readonly (readonly string[] | undefined)[] {
  let folders: readonly string[] = [''];
  return line.parts.map((part, at) => {
    const paths = lookedAt(part, shell, programs);
    if (paths?.length === 0 && handedPaths(line, at, shell)) {
      return undefined;
    }
    // Past a few moves the folders to judge from grow too many: the parts after them are asked about.
    if (paths === undefined || folders.length > MOST_FOLDERS) {
      return undefined;
    }
    const from = folders.flatMap((folder) =>
      paths.map((path) => (folder === '' ? path : `${folder}/${path}`)),
    );
    if (MOVING.has(first(part)) && paths.length === 1) {
      folders = [...new Set([...folders, ...from])];
    }
    return from;
  });
}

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

/**
 * Programs whose every use is on the danger list: they delete, change
 * what a computer runs as or whether it runs, end other programs, or send
 * and fetch over the network. What they do cannot be taken back, or
 * reaches beyond this computer.
 */
const DANGEROUS = new Set([
  ...['rm', 'rmdir', 'unlink', 'shred', 'truncate', 'del', 'erase', 'rd'],
  ...['remove-item', 'ri', 'clear-content', 'clc', 'clear-item', 'cli', 'clear-recyclebin'],
  ...['sudo', 'su', 'doas', 'runas', 'pkexec'],
  ...['shutdown', 'reboot', 'halt', 'poweroff', 'stop-computer', 'restart-computer'],
  ...['format', 'format-volume', 'clear-disk', 'diskpart', 'dd', 'mkfs', 'fdisk', 'diskutil'],
  ...['kill', 'killall', 'pkill', 'taskkill', 'stop-process', 'spps'],
  ...['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'scp', 'ssh'],
  ...['sftp', 'rsync', 'nc', 'ncat', 'certutil', 'bitsadmin', 'start-bitstransfer', 'robocopy'],
  ...['gh', 'crontab', 'reg', 'schtasks'],
]);

/** Commands of a program that are on the danger list, by the program. */
const DANGEROUS_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['push', 'reset', 'clean', 'rebase', 'filter-branch', 'restore', 'rm']),
  npm: new Set(['publish', 'unpublish', 'deprecate']),
  pnpm: new Set(['publish']),
  yarn: new Set(['publish', 'npm']),
  bun: new Set(['publish']),
  cargo: new Set(['publish', 'yank']),
  docker: new Set(['push', 'rm', 'rmi', 'prune', 'kill', 'down']),
  podman: new Set(['push', 'rm', 'rmi', 'prune', 'kill', 'down']),
};

/** Options of git that take the next word as their value. */
const GIT_VALUED = new Set([
  ...['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source'],
  ...['--exec-path', '--super-prefix'],
]);

/** Shells, which run a command of their own when given one as text. */
const SHELLS = new Set([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd'],
]);

/** Programs that run the command given after them. */
const RUN_ANOTHER = new Set([
  ...['env', 'nohup', 'nice', 'ionice', 'timeout', 'xargs', 'stdbuf', 'watch', 'busybox'],
  ...['setsid', 'chroot', 'flock', 'caffeinate', 'forfiles', 'wsl'],
]);

/**
 * The name of a program as a system finds it: without its folder, without
 * an ending that Windows runs, and in small letters, since Windows and the
 * usual disk of a Mac find a program in any case.
 */
function programName(word: string): string {
  const name = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1);
  return name.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

/** Whether an option, in small letters, hands a shell a command as text. PowerShell takes the start of a name for the whole. */
function givesCommand(shell: string, option: string): boolean {
  if (shell === 'cmd') {
    // Its switches may stand together in one word: `/d/c`.
    return /\/[ck]/.test(option);
  }
  if (shell === 'pwsh' || shell === 'powershell') {
    return (
      option.length > 1 &&
      option.startsWith('-') &&
      ('-command'.startsWith(option) || '-encodedcommand'.startsWith(option) || option === '-ec')
    );
  }
  return /^-[a-z]*c[a-z]*$/.test(option);
}

/** Whether a name is of a program whose every use is on the danger list. */
function alwaysDangerous(name: string): boolean {
  return DANGEROUS.has(name) || name.startsWith('mkfs.');
}

/** Whether the words after `git` are on the danger list. */
function dangerousGit(rest: readonly string[]): boolean {
  // A setting given for one run can name another command, or a program, by a name of its own.
  if (rest.some((word) => /^alias\./i.test(word) || word.startsWith('--config-env'))) {
    return true;
  }
  // The command of git is the first word after its own options.
  let at = 0;
  while (at < rest.length && (rest[at] ?? '').startsWith('-')) {
    at += GIT_VALUED.has(rest[at] ?? '') ? 2 : 1;
  }
  const command = (rest[at] ?? '').toLowerCase();
  const after = rest.slice(at + 1);
  const has = (...words: string[]): boolean => after.some((word) => words.includes(word));
  const short = (letter: string): boolean =>
    after.some((word) => /^-[a-zA-Z]+$/.test(word) && word.includes(letter));
  return (
    (DANGEROUS_COMMANDS.git?.has(command) ?? false) ||
    (command === 'branch' &&
      (short('D') || ((short('d') || has('--delete')) && (short('f') || has('--force'))))) ||
    (command === 'stash' && has('drop', 'clear')) ||
    (command === 'checkout' && (short('f') || has('--force', '--', '.'))) ||
    (command === 'switch' && (short('f') || has('--force', '--discard-changes'))) ||
    (command === 'tag' && (short('d') || has('--delete'))) ||
    (command === 'worktree' && has('remove')) ||
    (command === 'update-ref' && (short('d') || has('--delete'))) ||
    (command === 'reflog' && has('expire', 'delete'))
  );
}

/**
 * Whether a plain command is on the danger list. Such a command is asked
 * about every time: allowed for good once, it would run unasked in every
 * later chat of the folder.
 */
export function dangerous(words: CommandWords, nested = false): boolean {
  const word = words[0] ?? '';
  const name = programName(word);
  // The Windows shell ends the name of its own command at a slash or a comma: `rd/s/q` is `rd`.
  const stuck = /^[^/\\,;=]+(?=[/,;=])/.exec(word)?.[0].toLowerCase();
  if (alwaysDangerous(name) || (stuck !== undefined && alwaysDangerous(stuck))) {
    return true;
  }
  const rest = words.slice(1);
  if (name === 'find') {
    return rest.some((one) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(one));
  }
  if (name === 'git') {
    return dangerousGit(rest);
  }
  // A shell given a command as text runs what cannot be read here.
  if (SHELLS.has(name)) {
    return rest.some((one) => givesCommand(name, one.toLowerCase()));
  }
  // What runs the command after it is as dangerous as that command, wherever it starts.
  // Each start is looked at once: one that is such a program again is covered by the starts after it.
  if (RUN_ANOTHER.has(name)) {
    return !nested && rest.some((_, at) => dangerous(rest.slice(at), true));
  }
  // For the others, a dangerous command anywhere among the words is enough: it asks more often, never less.
  const commands = Object.hasOwn(DANGEROUS_COMMANDS, name) ? DANGEROUS_COMMANDS[name] : undefined;
  return commands !== undefined && rest.some((one) => commands.has(one.toLowerCase()));
}

/** Programs that fetch and set up packages for a whole system: every use is asked about. */
const SYSTEM_INSTALLERS = new Set([
  ...['brew', 'apt', 'apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk', 'snap', 'flatpak'],
  ...['choco', 'winget', 'scoop', 'port', 'nix-env', 'install-module', 'install-package'],
  ...['conda', 'mamba', 'micromamba', 'pipenv', 'pdm', 'corepack', 'nvm', 'fnm', 'volta'],
  ...['msiexec', 'install-psresource', 'install-script', 'update-module', 'save-module'],
  // These fetch a program and run it at once.
  ...['npx', 'pnpx', 'bunx', 'uvx', 'pipx'],
]);

/** Commands of a program that fetch packages, by the program. */
const INSTALLING: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set([
    ...['install', 'i', 'add', 'ci', 'update', 'upgrade', 'up', 'exec', 'x', 'create', 'init'],
    ...['it', 'ic', 'clean-install', 'install-test', 'install-ci-test', 'link', 'ln', 'rebuild'],
  ]),
  pnpm: new Set([
    'install',
    'i',
    'add',
    'update',
    'up',
    'upgrade',
    'dlx',
    'create',
    'link',
    'rebuild',
  ]),
  yarn: new Set(['install', 'add', 'up', 'upgrade', 'dlx', 'create', 'link']),
  bun: new Set(['install', 'i', 'add', 'update', 'x', 'create']),
  pip: new Set(['install', 'download']),
  pip3: new Set(['install', 'download']),
  // `uv run` fetches what the project names before it runs.
  uv: new Set(['add', 'sync', 'pip', 'tool', 'run']),
  poetry: new Set(['install', 'add', 'update']),
  cargo: new Set(['install', 'add', 'update', 'binstall']),
  go: new Set(['install', 'get']),
  gem: new Set(['install', 'update']),
  bundle: new Set(['install', 'update', 'add']),
  composer: new Set(['install', 'require', 'update']),
  dotnet: new Set(['add', 'restore', 'tool']),
  deno: new Set(['install', 'add']),
  // An image is fetched, and what it holds runs.
  docker: new Set(['run', 'pull', 'exec', 'build', 'compose']),
  podman: new Set(['run', 'pull', 'exec', 'build', 'compose']),
};

/**
 * Options that hand a program its code as text, by the program. The code
 * may stand in the same word as its option: `-c'code'`, `--eval=code`.
 */
const CODE_AS_TEXT: Readonly<Record<string, RegExp>> = {
  node: /^(-[a-z]*[ep]|--eval|--print)/,
  nodejs: /^(-[a-z]*[ep]|--eval|--print)/,
  bun: /^(-e|--eval|-p|--print)/,
  tsx: /^(-e|--eval)/,
  'ts-node': /^(-[a-z]*[ep]|--eval|--print)/,
  python: /^-[a-zA-Z]*c/,
  py: /^-[a-zA-Z]*c/,
  pypy: /^-[a-zA-Z]*c/,
  ruby: /^-[a-zA-Z]*e/,
  perl: /^-[a-zA-Z]*[eE]/,
  php: /^-r/,
  lua: /^-e/,
  rscript: /^-e/,
  deno: /^eval$/,
};

/** Whether a plain command fetches packages: what they bring runs code that was never looked at. */
function installs(words: CommandWords): boolean {
  const whole = programName(words[0] ?? '');
  if (SYSTEM_INSTALLERS.has(whole)) {
    return true;
  }
  // A name may end in its version: `pip3.11`, `python3`.
  const name = whole.replace(/[0-9.]+$/, '');
  // `python -m pip install` is pip under another name.
  if (name === 'python' || name === 'py' || name === 'pypy') {
    return words.slice(1).some((word) => /^(-m)?pip[0-9.]*$/.test(word.toLowerCase()));
  }
  // `go run` fetches a program named with its version, and runs it.
  if (name === 'go' && words.slice(1).some((word) => word.includes('@'))) {
    return true;
  }
  const commands = Object.hasOwn(INSTALLING, name) ? INSTALLING[name] : undefined;
  if (commands === undefined) {
    return false;
  }
  const rest = words.slice(1).map((word) => word.toLowerCase());
  // Without a command of their own, these two fetch all the project names.
  if ((name === 'yarn' || name === 'bundle') && rest.every((word) => word.startsWith('-'))) {
    return true;
  }
  // After these the next word names a script of the project, whatever it is called.
  if (/^(npm|pnpm|yarn|bun)$/.test(name) && /^(run|run-script|test|t|start)$/.test(rest[0] ?? '')) {
    return false;
  }
  return rest.some((word) => commands.has(word));
}

/** Whether a plain command is given its code as text, which cannot be read here. */
function codeAsText(words: CommandWords): boolean {
  const name = programName(words[0] ?? '').replace(/[0-9.]+$/, '');
  const option = Object.hasOwn(CODE_AS_TEXT, name) ? CODE_AS_TEXT[name] : undefined;
  return option !== undefined && words.slice(1).some((word) => option.test(word));
}

/**
 * Programs asked about wherever they stand in a command, beside the danger
 * list: they reach the network or other computers, change what a system
 * runs, delete, or take code as text in a way of their own.
 */
const ASKED_ANYWHERE = new Set([
  ...['ftp', 'telnet', 'netcat', 'socat', 'aria2c', 'rclone', 'sshpass', 'proxychains'],
  ...['tskill', 'wmic', 'systemctl', 'launchctl', 'setx', 'icacls', 'takeown', 'gsudo'],
  ...['rimraf', 'cipher', 'kubectl', 'terraform', 'gcloud', 'mshta', 'rundll32', 'wscript'],
  ...['cscript', 'awk', 'gawk', 'osascript', 'psql', 'sqlite3', 'mysql', 'mongosh', 'redis-cli'],
  ...['invoke-item', 'send-mailmessage', 'enter-pssession', 'set-executionpolicy'],
]);

/** Names of the danger list that are too often a plain word, such as a script named `format`. */
const PLAIN_WORDS = new Set(['format', 'port', 'reg', 'snap']);

/** Programs that read files: one that does not count as only looking reads what was not judged. */
const READING = new Set([
  ...['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'type', 'more', 'less'],
  ...['findstr', 'strings', 'xxd', 'od', 'hexdump', 'nl', 'tac', 'bat', 'ls', 'dir', 'tree'],
  ...['get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci'],
]);

/** Programs that run code they read: without a file to run they take it from what is piped to them. */
const INTERPRETERS = new Set([
  ...['node', 'nodejs', 'python', 'py', 'pypy', 'ruby', 'perl', 'php', 'tsx'],
  ...['ts-node', 'lua', 'rscript'],
]);

/** Options with which a program tells of itself or runs the project's tests, and reads no code. */
const TELLING = /^(-v|-V|--version|-h|--help|--test)$/;

/** Files a shell runs as a script. */
const SCRIPT = /\.(sh|bash|zsh|ksh|fish|ps1|cmd|bat)$/i;

/** Commands of git that are ordinary work. Every other is asked about. */
const ORDINARY_GIT = new Set([
  ...['status', 'diff', 'log', 'show', 'add', 'commit', 'blame', 'rev-parse', 'ls-files'],
  ...['describe', 'init', 'grep', 'shortlog', 'merge', 'cherry-pick', 'revert', 'mv', 'stash'],
  ...['branch', 'switch', 'tag', 'worktree', 'checkout'],
]);

/** Whether a piece of a word names a place outside the folder, or one on the network. */
function outside(piece: string, shell: CommandShell): boolean {
  return (
    piece.includes('://') ||
    piece.startsWith('~') ||
    piece.startsWith('\\') ||
    // A drive of Windows, a store of PowerShell, or a kind of address: a name, then a colon.
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(piece) ||
    /(^|[\\/])\.\.([\\/]|$)/.test(piece) ||
    // In the Windows shell a word that starts with one slash is a switch, unless a folder follows.
    (shell === 'cmd' ? /^\/[^/\\]*[/\\.]/.test(piece) : piece.startsWith('/'))
  );
}

/** Whether a word names a place outside the folder, or one on the network. */
function reachesOut(word: string, shell: CommandShell): boolean {
  // A place may stand after an option in the same word, or among several words in one: `-o/etc/x`, `--out=/etc/x`.
  return word.split(/[=\s@,;'"]+/).some((piece) => {
    const value = /^-[a-zA-Z]./.test(piece) ? piece.slice(2) : piece;
    return outside(piece, shell) || outside(value, shell);
  });
}

/** Whether the words after `git` are ordinary work. */
function ordinaryGit(rest: readonly string[]): boolean {
  if (dangerousGit(rest)) {
    return false;
  }
  // Before its command, git takes a folder and whether to page. Any other option there is asked about.
  let at = 0;
  while (at < rest.length && (rest[at] ?? '').startsWith('-')) {
    const option = rest[at] ?? '';
    if (option === '-C') {
      at += 2;
    } else if (option === '--no-pager' || option === '-P') {
      at += 1;
    } else {
      return false;
    }
  }
  const command = (rest[at] ?? '').toLowerCase();
  const after = rest.slice(at + 1);
  if (!ORDINARY_GIT.has(command)) {
    return false;
  }
  const forced = after.some((word) => /^(-[a-zA-Z]*[fCBM][a-zA-Z]*|--force.*)$/.test(word));
  if (['branch', 'switch', 'worktree', 'tag'].includes(command)) {
    return !forced && !after.includes('remove') && !after.includes('prune');
  }
  // Only to begin a branch: any other use may throw away changes to files.
  if (command === 'checkout') {
    return after[0] === '-b';
  }
  // An option of `git grep` that opens the files it finds in a program.
  if (command === 'grep') {
    return !after.some((word) => /^(-O|--open-files-in-pager)/.test(word));
  }
  return true;
}

/** Whether the words from one start on are asked about wherever ordinary work runs unasked. */
function askedFrom(words: CommandWords, start: boolean): boolean {
  const name = programName(words[0] ?? '');
  if (!start && PLAIN_WORDS.has(name)) {
    return false;
  }
  return (
    ASKED_ANYWHERE.has(name) ||
    // Programs that run another are looked through from the start alone: every later start is judged here too.
    dangerous(words, !start) ||
    installs(words) ||
    codeAsText(words)
  );
}

/** Programs of everyday work that take no command of their own: they build, check, test or tidy the project. */
const KNOWN_TOOLS = new Set([
  ...['tsc', 'eslint', 'prettier', 'biome', 'vitest', 'jest', 'mocha', 'pytest', 'ruff', 'mypy'],
  ...['black', 'flake8', 'pylint', 'rustfmt', 'gofmt', 'phpunit', 'rspec', 'make', 'ninja'],
  ...['vite', 'webpack', 'rollup', 'mkdir', 'touch', 'cp', 'mv', 'sleep', 'true', 'which'],
  ...['where', 'start-sleep', 'invoke-pester'],
]);

/** The commands of a program that are everyday work, by the program. Any other command of it is asked about. */
const KNOWN_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(['run', 'run-script', 'test', 't', 'start', 'ls', 'list']),
  // These also run a script of the project by its name alone.
  pnpm: new Set([
    'run',
    'test',
    't',
    'start',
    'build',
    'lint',
    'format',
    'typecheck',
    'check',
    'dev',
  ]),
  yarn: new Set(['run', 'test', 'start', 'build', 'lint', 'format', 'typecheck', 'check', 'dev']),
  bun: new Set(['run', 'test', 'start', 'build', 'lint', 'format', 'typecheck', 'check', 'dev']),
  cargo: new Set(['build', 'test', 'check', 'fmt', 'clippy', 'run', 'bench', 'doc']),
  go: new Set(['build', 'test', 'vet', 'fmt', 'run']),
  dotnet: new Set(['build', 'test', 'run', 'format']),
  mvn: new Set(['test', 'compile', 'package', 'verify', 'clean']),
  mvnw: new Set(['test', 'compile', 'package', 'verify', 'clean']),
  gradle: new Set(['test', 'build', 'check', 'assemble', 'clean']),
  gradlew: new Set(['test', 'build', 'check', 'assemble', 'clean']),
  deno: new Set(['test', 'fmt', 'lint', 'check', 'task', 'run']),
  playwright: new Set(['test']),
  cypress: new Set(['run']),
};

/** Programs that take several commands in one line: each must be known. */
const EVERY_COMMAND = new Set(['mvn', 'mvnw', 'gradle', 'gradlew']);

/** Options that hand a known program another program to run, or make it fetch. */
const ASKED_OPTIONS = /^-{1,2}(exec|toolexec|config|install-types|eval)\b/i;

/** Names of files that hold keys and passwords. */
const SECRET =
  /(^|[\\/])(\.env(\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials(\.json)?)$|\.(pem|key|pfx|p12)$/i;

/** A word a build program takes as plain: a name, a path of the folder, or one of a few options. */
const BUILD_WORD = /^([A-Za-z0-9_./][A-Za-z0-9_./-]*|-j[0-9]*|-k|-s|-B)$/;

/** Programs that run the command after one word of their own, with nothing fetched for it. */
const RUNS_THE_REST: Readonly<Record<string, string>> = {
  pnpm: 'exec',
  yarn: 'exec',
  bundle: 'exec',
  poetry: 'run',
};

/** Parts of Python that are everyday work when run by `python -m`. */
const KNOWN_MODULES = new Set(['pytest', 'unittest', 'mypy', 'ruff', 'black', 'flake8', 'pylint']);

/** Options of PowerShell, each with how many words it takes, that change nothing about what is run. */
const QUIET_OPTIONS: Readonly<Record<string, number>> = {
  '-noprofile': 1,
  '-nologo': 1,
  '-noninteractive': 1,
  '-executionpolicy': 2,
  '-file': 1,
};

/** The most words of a command that are judged one by one: a longer one is asked about. */
const MOST_WORDS = 400;

/**
 * Whether the words after a shell name nothing but a script of the folder
 * to run. A shell given anything else may read its commands from what is
 * piped to it.
 */
function runsScript(name: string, rest: readonly string[]): boolean {
  if (name === 'cmd') {
    return false;
  }
  let at = 0;
  if (name === 'pwsh' || name === 'powershell') {
    for (;;) {
      const takes = QUIET_OPTIONS[(rest[at] ?? '').toLowerCase()];
      if (takes === undefined) {
        break;
      }
      at += takes;
    }
  }
  return SCRIPT.test(rest[at] ?? '');
}

/**
 * Whether a plain command is asked about even where ordinary work runs
 * unasked. Ordinary work is what is known to be: a program of everyday
 * work, a script of the folder, or a command of git that loses nothing.
 * Any program that is not known is asked about, and so is a known one
 * given a word that deletes, fetches, reaches out of the folder, or
 * hands it code as text. It asks more often than needed, never less.
 */
export function alwaysAsked(words: CommandWords, shell: CommandShell = 'posix'): boolean {
  if (words.length > MOST_WORDS) {
    return true;
  }
  // The Windows shell lets these stand before the name of a command.
  const program = (words[0] ?? '').replace(/^[@,;=]+/, '');
  const part = [program, ...words.slice(1)];
  const rest = part.slice(1);
  const whole = programName(program);
  const name = whole.replace(/[0-9.]+$/, '');
  if (MOVING.has(name) || CHANGING.has(name) || program.includes('=') || READING.has(name)) {
    return true;
  }
  if (name === 'git') {
    // What a message says is no command or place: the words of git are judged by its own rules.
    if (rest.length > 0 && rest.every((word) => TELLING.test(word))) {
      return false;
    }
    const said = rest.filter((word, at) => !/^(-m|--message)$/.test(rest[at - 1] ?? ''));
    return said.some((word) => reachesOut(word, shell) || SECRET.test(word)) || !ordinaryGit(rest);
  }
  // A lone dash makes a program read what is piped to it. A value given by name may name a program to run.
  if (
    part.some(
      (word) =>
        word === '-' ||
        word.includes('=') ||
        reachesOut(word, shell) ||
        SECRET.test(word) ||
        ASKED_OPTIONS.test(word),
    )
  ) {
    return true;
  }
  // The programs that run the rest of the line: the rest is judged.
  if (rest[0] !== undefined && RUNS_THE_REST[name] === rest[0].toLowerCase()) {
    return rest.length === 1 || alwaysAsked(rest.slice(1), shell);
  }
  let known: boolean;
  if (SHELLS.has(name)) {
    known = runsScript(name, rest);
  } else if (INTERPRETERS.has(name)) {
    // The file to run comes first: after an option, such a program may run what is piped to it.
    known =
      (rest[0] !== undefined && !rest[0].startsWith('-')) ||
      (rest.length > 0 && rest.every((word) => TELLING.test(word))) ||
      (name === 'python' && rest[0] === '-m' && KNOWN_MODULES.has(rest[1] ?? ''));
  } else if (rest.length > 0 && rest.every((word) => TELLING.test(word))) {
    // Any program asked only to tell of itself.
    known = true;
  } else if (Object.hasOwn(KNOWN_COMMANDS, name)) {
    const commands = KNOWN_COMMANDS[name];
    // The command comes first: after an option, a word may be that option's value.
    known = EVERY_COMMAND.has(name)
      ? rest.length > 0 && rest.every((word) => commands?.has(word.toLowerCase()) ?? false)
      : (commands?.has((rest[0] ?? '').toLowerCase()) ?? false);
  } else if (name === 'make' || name === 'ninja') {
    // Only targets and a few plain options: these programs take rules and programs as text.
    known = rest.every((word) => BUILD_WORD.test(word));
  } else if (name === 'cmake') {
    known = rest[0] === '--build' && rest.slice(1).every((word) => BUILD_WORD.test(word));
  } else {
    // A program of the folder itself, named with its place, is the project's own.
    known = KNOWN_TOOLS.has(whole) || /^\.[\\/]/.test(program);
  }
  if (!known) {
    return true;
  }
  const pieces = part.flatMap((word) =>
    /[\s;|&]/.test(word) ? word.split(/[\s;|&'"()]+/).filter((one) => one !== '') : [word],
  );
  return (
    pieces.length > MOST_WORDS ||
    pieces.some((word) => /^(npm|jsr):/.test(word)) ||
    pieces.some((_, at) => askedFrom(pieces.slice(at), at === 0))
  );
}

/** What decides whether a part that only looks counts as such, beside how it is written. */
export interface LookingLimits {
  /** Whether a path, as a part gives it, may be read. */
  readonly readable: (path: string) => boolean;
  /** Whether a program found on the search path may count as one that only looks. */
  readonly programs: ProgramTrust;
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
  for (const [at, part] of parts.entries()) {
    const looks = read[at]?.every(limits.readable) ?? false;
    looking &&= looks;
    ordinary &&= looks || !alwaysAsked(part, shell);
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
