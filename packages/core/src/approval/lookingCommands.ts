import {
  type CommandLine,
  type CommandShell,
  type CommandWords,
  MOVING,
  first,
} from './commandLine.js';

// The commands that only look, and the paths each of them reads.

/**
 * A path that stays inside the folder the command runs in, and is no option,
 * nor an old form of one with a plus. A comma or an equals sign is refused as
 * well: the Windows shell reads them as a gap between two arguments of its
 * own commands. A colon names a drive, or a store of PowerShell that is no
 * folder. A star, a question mark or a bracket can stand for other names: the
 * Windows shell and PowerShell fill them in, also inside quotes.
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

/** How a command that deletes files may be written, when its files are to be told from it. */
const DELETING: Readonly<Record<CommandShell, { names: readonly string[]; flags: RegExp }>> = {
  posix: { names: ['rm'], flags: /^-[fv]+$/ },
  cmd: { names: ['del', 'erase'], flags: /^\/[fq]$/i },
  powershell: {
    names: ['remove-item', 'ri', 'rm', 'del', 'erase'],
    flags: /^-(force|literalpath|path|erroraction|ea)$/i,
  },
};

/** The files a plain command deletes, when it does nothing else and names each of them. */
export function deletedBy(
  words: CommandWords,
  shell: CommandShell,
): readonly [string, ...string[]] | undefined {
  const { names, flags } = DELETING[shell];
  const [name = '', ...rest] = words;
  if (!names.includes(shell === 'posix' ? name : name.toLowerCase())) {
    return undefined;
  }
  const given = rest.filter(
    (word, at) =>
      !flags.test(word) &&
      // The value of an option, which is no file.
      !(/^-(erroraction|ea)$/i.test(rest[at - 1] ?? '') && /^(stop|silentlycontinue)$/i.test(word)),
  );
  const [first, ...more] = given.map((word, at) =>
    // PowerShell takes several files as one list: `a.ts, b.ts`.
    shell === 'powershell' && at < given.length - 1 ? word.replace(/,$/, '') : word,
  );
  return first !== undefined && [first, ...more].every(inside) ? [first, ...more] : undefined;
}

/** What the value of an option may be. A name is text without a folder in it. */
type Value = 'number' | 'text' | 'name' | 'path' | 'names';

/** Names of properties as PowerShell takes them, one word or several: `Name, Length`. */
const PROPERTIES = /^[a-z]+(,[a-z]+)*,?$/i;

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
  /** Words that are no option: paths, text to show, names of properties, or nothing. */
  readonly rest: 'paths' | 'text' | 'names' | 'none';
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
    ...named(['select-object', 'select'], {
      flags: /^-unique$/,
      valued: {
        ...{ '-first': 'number', '-last': 'number', '-skip': 'number' },
        ...{ '-property': 'names', '-expandproperty': 'names' },
      },
      rest: 'names',
    }),
    ...named(['sort-object'], {
      flags: /^-(descending|unique)$/,
      valued: { '-property': 'names' },
      rest: 'names',
    }),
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
        (kind === 'names' && !PROPERTIES.test(value)) ||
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
  if (looking.rest === 'names') {
    return rest.every((word) => PROPERTIES.test(word)) ? paths : undefined;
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
export function handedPaths(
  { parts, piped }: CommandLine,
  at: number,
  shell: CommandShell,
): boolean {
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
