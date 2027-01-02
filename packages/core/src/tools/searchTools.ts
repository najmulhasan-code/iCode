import { spawn } from 'node:child_process';
import { quietPipes } from '../commands/childPipes.js';
import type { Tool, ToolOutcome } from '../loop/agentLoop.js';
import { shownLines } from './shownLines.js';
import { SECRET_GLOBS, type Workspace } from './workspace.js';

// The tools that find things in the workspace: files by name, and lines by
// what they hold. Both run the search program that ships with the editor
// (ripgrep), which walks a large repository quickly and leaves out what the
// repository's own ignore rules leave out.
//
// What a model writes is only ever data to that program: a pattern goes in
// after the option that takes a pattern, and a path after the end of the
// options. Files that usually hold secrets are left out before anything in
// them is read, and no pattern of files a model gives brings them back.
// Links are not followed. What the program says went wrong is not passed
// on: it can name paths, and the answer is in words of this file.
//
// A pattern of files a model gives can bring back a file that the
// repository ignores. This is intended: a model may ask for a build folder
// by name.

export const SEARCH_LIMITS = {
  /** The most matching lines `search_text` gives. */
  maxMatches: 100,
  /** The most bytes of output either tool gives. */
  maxBytes: 24 * 1024,
  /** The most characters of a matching line that are given. */
  maxLineChars: 300,
  /** The most lines around a match that can be asked for. */
  maxContext: 5,
  /** The most names `list_files` gives. */
  maxFiles: 200,
  /** The time a search may take, in milliseconds. */
  timeoutMs: 10_000,
} as const;

/** A failure. Its words are this file's own, so they are also what the person is told. */
const failed = (content: string): ToolOutcome => ({ content, failed: true, summary: content });

/** The plain patterns that every line with text in it matches. */
const ANY_TEXT = /^(\^|\$|\^?\.[*+]?|\^?\.[*+]\$|\.\$)$/;

/** What a search works on, in a few words: the pattern, and the place when one is given. */
function targetOf(pattern: unknown, path: unknown): string | undefined {
  const words = [
    ...(typeof pattern === 'string' ? [pattern] : []),
    ...(typeof path === 'string' ? [`in ${path}`] : []),
  ];
  return words.length === 0 ? undefined : words.join(' ');
}

/** How many there were, in words, with a plus when there are more than were taken. */
const counted = (count: number, more: boolean, one: string, many: string): string =>
  `${String(count)}${more ? '+' : ''} ${count === 1 && !more ? one : many}`;

/** What a search found, in words. With the lines around them, the files of the matches are not told apart. */
function found(lines: readonly string[], more: boolean): string {
  const words = counted(lines.length, more, 'line', 'lines');
  if (more) {
    return words;
  }
  const files = new Set(lines.map((line) => /^(.+?):\d+:/.exec(line)?.[1]));
  return files.size < 2 || files.has(undefined) ? words : `${words} in ${String(files.size)} files`;
}

/**
 * A line the search program gave, as it is read, and whether it matches: a
 * line around a match has a dash after its number, and stretches that lie
 * apart have one of dashes between them.
 */
function readable(line: string): { readonly text: string; readonly matches: boolean } {
  const [whole = '', path = '', number = '', sign = ''] = /^([^\0]*)\0(\d+)([:-])/.exec(line) ?? [];
  return whole === ''
    ? { text: line, matches: line !== '--' }
    : { text: `${path}${sign}${number}${sign}${line.slice(whole.length)}`, matches: sign === ':' };
}

/**
 * What every search leaves out: the bookkeeping of the repository, and
 * files that usually hold secrets. Of the patterns the program is given a
 * later one wins over an earlier one, so these go after a pattern of the
 * model, always.
 */
const LEFT_OUT = ['!**/.git', '!**/.git/**', ...SECRET_GLOBS.map((glob) => `!${glob}`)].flatMap(
  (glob) => ['--glob', glob],
);

/**
 * The same for the files of iCode's own, when they lie in the folder the
 * program is run in. They are named by their place. A character that means
 * something in a pattern becomes one that fits any single character.
 */
function storageOut(workspace: Workspace, root: string): string[] {
  const place = workspace.storageIn(root)?.replace(/[\\*?[\]{}]/g, '?');
  return place === undefined ? [] : ['--glob', `!/${place}`, '--glob', `!/${place}/**`];
}

/**
 * The ignore files of a folder count also where it is no repository, and
 * the patterns above match whatever the case of a name, as the names of
 * files do on some systems.
 */
const EVERYWHERE = ['--no-require-git', '--glob-case-insensitive'];

/** How long the program is given to end once it was told to, in milliseconds. */
const ENDING_MS = 2000;

interface Ran {
  /** The lines of output that were taken, without their line breaks. */
  readonly lines: readonly string[];
  /** Whether the output went on after what was taken. */
  readonly more: boolean;
  /**
   * How the program ended: 0 when it found something or was ended because
   * enough was taken, 1 when it found nothing, 2 when something went wrong.
   * Nothing when it was ended from outside and told no end of its own.
   */
  readonly code: number | undefined;
  /** Whether what went wrong is that the pattern is no regular expression it takes. */
  readonly badPattern: boolean;
}

/**
 * Why a run gave no answer, in words, or nothing when it gave one. A run
 * that went wrong for some files and still found lines gave an answer.
 */
function problemOf(ran: Ran): string | undefined {
  if (ran.code === undefined) {
    return 'it was stopped before it ended';
  }
  if (ran.code <= 1 || ran.lines.length > 0) {
    return undefined;
  }
  return ran.badPattern
    ? 'the pattern is no regular expression that can be used. With literal set, a pattern is taken as plain text'
    : 'the search program failed';
}

/** Said after an answer of a run in which some files could not be read. */
const SOME_UNREAD = '\n[Some files could not be read and were left out.]';

const MAX_RULES_FILES = 1000;

/**
 * The paths of the AGENTS.md files below a root, as the files of the project
 * are listed: files that are ignored, hidden or kept from the model left
 * out. Nothing when they cannot be listed, or the listing takes too long.
 */
export function rulesFilesFinder(program: string): (root: string) => Promise<string[] | undefined> {
  return async (root) => {
    const args = [
      '--no-config',
      '--color=never',
      '--files',
      '--path-separator=/',
      '--no-follow',
      ...EVERYWHERE,
      '--glob',
      '**/AGENTS.md',
      ...LEFT_OUT,
      '--',
      '.',
    ];
    try {
      const ran = await runSearch(
        program,
        args,
        root,
        AbortSignal.timeout(10_000),
        MAX_RULES_FILES,
      );
      if (ran.code !== 0 && ran.code !== 1) {
        return undefined;
      }
      return ran.lines.map((line) => line.replace(/^\.\//, ''));
    } catch {
      return undefined;
    }
  };
}

/**
 * Runs the search program and takes its output up to a number of lines and
 * bytes. Once enough is taken the program is ended: nothing more is read.
 */
function runSearch(
  program: string,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  maxLines: number,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    quietPipes(child);
    const lines: string[] = [];
    let pending = '';
    let bytes = 0;
    let more = false;
    let complaint = '';
    let ended = false;
    const stop = (): void => {
      child.kill();
    };
    signal.addEventListener('abort', stop, { once: true });
    // A turn that was stopped already: the program is ended at once.
    if (signal.aborted) {
      stop();
    }
    const finish = (code: number | undefined): void => {
      if (!ended) {
        ended = true;
        signal.removeEventListener('abort', stop);
        resolve({ lines, more, code, badPattern: complaint.includes('regex parse error') });
      }
    };
    /**
     * Enough was taken: the program is ended, and the answer waits until it
     * has ended, so that nothing of it is still running when the tool
     * returns. Should it not end, the answer is given after a short while.
     */
    const enough = (): void => {
      child.kill();
      setTimeout(() => {
        finish(0);
      }, ENDING_MS).unref();
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (more) {
        return;
      }
      pending += chunk;
      for (;;) {
        const end = pending.indexOf('\n');
        if (end === -1) {
          break;
        }
        const line = pending.slice(0, end).replace(/\r$/, '');
        pending = pending.slice(end + 1);
        bytes += Buffer.byteLength(line) + 1;
        if (lines.length >= maxLines || bytes > SEARCH_LIMITS.maxBytes) {
          more = true;
          pending = '';
          enough();
          return;
        }
        lines.push(line);
      }
      // A line without an end that is longer than everything that is taken.
      if (pending.length > SEARCH_LIMITS.maxBytes) {
        more = true;
        pending = '';
        enough();
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (complaint.length < 500) {
        complaint = (complaint + chunk).slice(0, 500);
      }
    });
    child.on('error', (error) => {
      signal.removeEventListener('abort', stop);
      reject(error);
    });
    child.on('close', (code) => {
      if (pending !== '' && !more) {
        lines.push(pending.replace(/\r$/, ''));
      }
      // A program that was ended because enough was taken did what it was run for.
      finish(more ? 0 : (code ?? undefined));
    });
  });
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !value.includes('\0');
}

/**
 * Where a search starts, or why not: the folder of the workspace the path
 * is in, which the program is run in, and the path from there.
 */
async function startOf(
  workspace: Workspace,
  given: unknown,
): Promise<{ readonly at: string; readonly root: string } | { readonly refused: string }> {
  const located = await workspace.locate(given ?? '.', 'read');
  if ('refused' in located) {
    return { refused: located.refused };
  }
  if (!located.exists) {
    return { refused: 'nothing is there' };
  }
  return { at: located.relative === '' ? '.' : located.relative, root: located.root };
}

/**
 * The tool that finds lines by a pattern. It gives each matching line with
 * its file and line number, up to a stated number, and says when it stopped
 * early. Finding nothing is an answer, and not a failure.
 */
export function searchTextTool(workspace: Workspace, program: string): Tool {
  return {
    definition: {
      name: 'search_text',
      description: `Finds lines in the files of the workspace that match a regular expression, and returns each with its file and line number. At most ${String(SEARCH_LIMITS.maxMatches)} matches are returned; when there are more, narrow the pattern or the path. Files that the repository ignores are not searched.`,
      inputSchema: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'A regular expression, or with literal a plain text.',
          },
          path: {
            type: 'string',
            description:
              'A folder or a file to search in, from the folder of the workspace. Left out, the whole workspace.',
          },
          glob: {
            type: 'string',
            description: 'Only files whose path matches this pattern, such as *.ts or src/**/*.py.',
          },
          literal: { type: 'boolean', description: 'Take the pattern as plain text.' },
          ignore_case: {
            type: 'boolean',
            description: 'Match without regard to upper and lower case.',
          },
          context_lines: {
            type: 'integer',
            minimum: 0,
            maximum: SEARCH_LIMITS.maxContext,
            description: 'How many lines before and after each match to return as well.',
          },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    changes: false,
    timeoutMs: SEARCH_LIMITS.timeoutMs,
    check(input) {
      if (!isText(input.pattern)) {
        return 'pattern must be a text';
      }
      if (input.path !== undefined && !isText(input.path)) {
        return 'path must be a text';
      }
      if (input.glob !== undefined && (!isText(input.glob) || input.glob.startsWith('!'))) {
        return 'glob must be a pattern of files to search';
      }
      for (const flag of ['literal', 'ignore_case'] as const) {
        if (input[flag] !== undefined && typeof input[flag] !== 'boolean') {
          return `${flag} must be true or false`;
        }
      }
      const context = input.context_lines;
      if (
        context !== undefined &&
        (typeof context !== 'number' ||
          !Number.isSafeInteger(context) ||
          context < 0 ||
          context > SEARCH_LIMITS.maxContext)
      ) {
        return `context_lines must be a whole number from 0 to ${String(SEARCH_LIMITS.maxContext)}`;
      }
      const known = ['pattern', 'path', 'glob', 'literal', 'ignore_case', 'context_lines'];
      const unknown = Object.keys(input).find((key) => !known.includes(key));
      return unknown === undefined ? undefined : `there is no input named ${unknown}`;
    },
    target(input) {
      const { pattern, path, literal } = input;
      const any = literal !== true && typeof pattern === 'string' && ANY_TEXT.test(pattern);
      return targetOf(any ? 'any text' : pattern, path);
    },
    async run(input, signal) {
      const start = await startOf(workspace, input.path);
      if ('refused' in start) {
        return failed(`Not searched: ${start.refused}.`);
      }
      const context = (input.context_lines as number | undefined) ?? 0;
      const args = [
        // Nothing from a settings file of the person, and nothing in colour.
        '--no-config',
        '--color=never',
        '--line-number',
        '--with-filename',
        '--no-heading',
        // Nothing else tells a match from a line around it when a name holds a number.
        '--null',
        '--path-separator=/',
        // Files whose names begin with a dot are searched too; links are not followed.
        '--hidden',
        '--no-follow',
        ...EVERYWHERE,
        `--max-columns=${String(SEARCH_LIMITS.maxLineChars)}`,
        '--max-columns-preview',
        ...(typeof input.glob === 'string' ? ['--glob', input.glob] : []),
        ...LEFT_OUT,
        ...storageOut(workspace, start.root),
        ...(input.literal === true ? ['--fixed-strings'] : []),
        ...(input.ignore_case === true ? ['--ignore-case'] : []),
        ...(context > 0 ? [`--context=${String(context)}`] : []),
        // The pattern after the option that takes one, and the path after
        // the end of the options: neither can be read as an option.
        '--regexp',
        input.pattern as string,
        '--',
        start.at,
      ];
      // With lines around the matches the output has more lines than matches.
      const most = SEARCH_LIMITS.maxMatches * (1 + 2 * context);
      const ran = await runSearch(program, args, start.root, signal, most);
      const problem = problemOf(ran);
      if (problem !== undefined) {
        return failed(`Not searched: ${problem}.`);
      }
      if (ran.lines.length === 0) {
        return { content: 'No line matches.', summary: 'no line matches' };
      }
      const tail = ran.more
        ? '\n[The search stopped here: there are more matches. Narrow the pattern or the path to see the rest.]'
        : '';
      const lines = ran.lines.map(readable);
      const matching = lines.filter(({ matches }) => matches).map(({ text }) => text);
      return {
        content: `${lines.map(({ text }) => text).join('\n')}${tail}${ran.code === 2 ? SOME_UNREAD : ''}`,
        summary: found(matching, ran.more),
        // The person sees which files matched: the lines around are for the model.
        output: shownLines(matching.map((line) => line.replace(/^\.\//, ''))),
      };
    },
  };
}

/**
 * The tool that lists files by name, newest first. It gives up to a stated
 * number of names and says when there are more.
 */
export function listFilesTool(workspace: Workspace, program: string): Tool {
  return {
    definition: {
      name: 'list_files',
      description: `Lists files of the workspace, the most recently changed first. At most ${String(SEARCH_LIMITS.maxFiles)} names are returned; when there are more, narrow the pattern or the path. Files that the repository ignores are not listed.`,
      inputSchema: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description:
              'Only files whose path matches this pattern, such as *.ts or src/**/*.test.ts. Left out, every file.',
          },
          path: {
            type: 'string',
            description:
              'A folder to list, from the folder of the workspace. Left out, the whole workspace.',
          },
        },
        additionalProperties: false,
      },
    },
    changes: false,
    timeoutMs: SEARCH_LIMITS.timeoutMs,
    check(input) {
      if (
        input.pattern !== undefined &&
        (!isText(input.pattern) || input.pattern.startsWith('!'))
      ) {
        return 'pattern must be a pattern of files to list';
      }
      if (input.path !== undefined && !isText(input.path)) {
        return 'path must be a text';
      }
      const unknown = Object.keys(input).find((key) => !['pattern', 'path'].includes(key));
      return unknown === undefined ? undefined : `there is no input named ${unknown}`;
    },
    target(input) {
      return targetOf(input.pattern, input.path);
    },
    async run(input, signal) {
      const start = await startOf(workspace, input.path);
      if ('refused' in start) {
        return failed(`Not listed: ${start.refused}.`);
      }
      const args = [
        '--no-config',
        '--color=never',
        '--files',
        '--path-separator=/',
        '--hidden',
        '--no-follow',
        ...EVERYWHERE,
        '--sortr=modified',
        ...(typeof input.pattern === 'string' ? ['--glob', input.pattern] : []),
        ...LEFT_OUT,
        ...storageOut(workspace, start.root),
        '--',
        start.at,
      ];
      const ran = await runSearch(program, args, start.root, signal, SEARCH_LIMITS.maxFiles);
      const problem = problemOf(ran);
      if (problem !== undefined) {
        return failed(`Not listed: ${problem}.`);
      }
      if (ran.lines.length === 0) {
        return { content: 'No file matches.', summary: 'no file matches' };
      }
      const names = ran.lines.map((line) => line.replace(/^\.\//, ''));
      const tail = ran.more
        ? '\n[The list stopped here: there are more files. Narrow the pattern or the path to see the rest.]'
        : '';
      return {
        content: `${names.join('\n')}${tail}${ran.code === 2 ? SOME_UNREAD : ''}`,
        summary: counted(names.length, ran.more, 'file', 'files'),
        output: shownLines(names),
      };
    },
  };
}
