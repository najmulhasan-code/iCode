import {
  MAX_COMMAND_CHARS,
  MAX_COMMAND_PARTS,
  MAX_COMMAND_QUESTION,
  MAX_LIVE_OUTPUT_CHARS,
  type ProposedCommand,
} from '@icode/protocol';
import { constants, statSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import type { Proposal, Tool, ToolOutcome } from '../loop/agentLoop.js';
import { type CommandShell, commandLine } from '../approval/commandLine.js';
import { type LookingLimits, decideCommand } from '../approval/commandRules.js';
import { deletedBy, pathsLookedAt, programOf } from '../approval/lookingCommands.js';
import { type CommandResult, type CommandRun, runCommand } from '../commands/commandRunner.js';
import { BACKGROUND, type ConversationBackground } from '../commands/backgroundCommands.js';
import { oneLine } from './oneLine.js';
import { SAVED_OUTPUT, type SavedFile, type SavedOutputs } from '../commands/savedOutput.js';
import { type ToolShell, findShell, readingOf } from '../commands/shells.js';
import {
  type ChangedFile,
  type FileChange,
  type ToolResult,
  WHAT_IT_DID_IS_NOT_KNOWN,
  changedFiles,
} from './tools.js';
import { type Workspace, fileName } from './workspace.js';
import type { ChangedPath } from '../changes/snapshotStore.js';
import type { FileName } from '../changes/turnChanges.js';
import type { WriteRecord } from '../changes/writeRecord.js';

// The tool that runs a command for the model. It never runs one by itself:
// it works out what the person is asked, and the command starts only after
// their yes, or the yes their client gives for them from their own list.

export const COMMAND_LIMITS = {
  /** How long a command may run when the model names no time. */
  defaultSeconds: 120,
  /** The longest time the model may ask for. */
  maxSeconds: 600,
  /** The most that is kept of what a command wrote, in bytes. */
  outputBytes: 30_000,
} as const;

/** How long the runner may take to end a command after its time, before the loop gives up on it. */
const END_MS = 15_000;

/**
 * Variables that are not passed on to a command: by their names they hold
 * a key, a token or a password, or name a program that hands out the
 * person's sign-in, and a command has no need of the person's.
 */
const KEPT_BACK = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|_PAT|_PASS|_DSN|ASKPASS)$/i;

/** What the editor sets so that its own git can ask it for the person's sign-in. */
const OF_THE_EDITOR = /^(VSCODE_GIT_|ELECTRON_RUN_AS_NODE$)/i;

/**
 * What would change how a shell reads a command: a file bash or sh runs
 * before it, a list of folders `cd` looks in before the one named,
 * functions of bash handed down under the names of commands, options bash
 * turns on before anything else, the prompt bash shows and expands when it
 * traces, programs bash is told not to find, and where it writes a trace.
 */
const CHANGES_THE_SHELL =
  /^(BASH_ENV|ENV|CDPATH|BASH_FUNC_.*|SHELLOPTS|BASHOPTS|PS4|EXECIGNORE|BASH_XTRACEFD|POSIXLY_CORRECT)$/;

/**
 * Options a command of the shell or a program takes from the environment
 * before those it was given: the Windows shell's dir, and older versions
 * of grep. Either could make a command that only looks read every folder.
 */
const ADDS_OPTIONS = /^(DIRCMD|GREP_OPTIONS)$/i;

/** The names that choose how a program reads text. */
const LOCALE = ['LC_ALL', 'LC_CTYPE', 'LANG'];

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A language setting that reads text as UTF-8, for a system on which none
 * is set: programs then read and write plain ASCII, and lose every other
 * letter. On Linux the plain one, C.UTF-8, only where it is installed; on
 * macOS the one every Mac has. One that is set is the person's, and kept.
 */
export function utf8Locale(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = isFolder,
): Record<string, string> {
  if (LOCALE.some((name) => (env[name] ?? '') !== '')) {
    return {};
  }
  if (platform === 'darwin') {
    return exists('/usr/share/locale/en_US.UTF-8') ? { LC_CTYPE: 'en_US.UTF-8' } : {};
  }
  if (platform === 'linux') {
    return exists('/usr/lib/locale/C.utf8') || exists('/usr/lib/locale/C.UTF-8')
      ? { LC_CTYPE: 'C.UTF-8' }
      : {};
  }
  return {};
}

/**
 * Set for every command, since nobody is at its keyboard: git shows its
 * output whole and never waits for a password, programs that page through
 * text print it, Python writes UTF-8 whatever the system's code page, and a
 * program can tell that an agent runs it. A pager is named only where `cat`
 * is sure to be found; git brings its own on Windows.
 */
export function quietSettings(
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return {
    GIT_PAGER: 'cat',
    ...(platform === 'win32' ? {} : { PAGER: 'cat' }),
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'false',
    PYTHONUTF8: '1',
    AI_AGENT: 'icode',
  };
}

/** The environment a command sees: the engine's own, without what holds a secret, and quiet. */
export function commandEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists?: (path: string) => boolean,
): NodeJS.ProcessEnv {
  const quiet = { ...quietSettings(platform), ...utf8Locale(env, platform, exists) };
  // Names on Windows are the same whatever their case: one of the person's
  // that differs only in case would stand beside the quiet one, and either could win.
  const set = new Set(Object.keys(quiet).map((name) => name.toUpperCase()));
  const seen: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      !KEPT_BACK.test(name) &&
      !OF_THE_EDITOR.test(name) &&
      !CHANGES_THE_SHELL.test(name) &&
      !ADDS_OPTIONS.test(name) &&
      !set.has(name.toUpperCase())
    ) {
      seen[name] = value;
    }
  }
  return { ...seen, ...quiet };
}

/** The most paths of one command that are looked up on the disk; past it, none counts as readable. */
const MOST_PATHS = 32;

/** What the limits of the commands that only look need of a workspace. */
type LookingPlace = Pick<Workspace, 'root'> & Partial<Pick<Workspace, 'locate' | 'folders'>>;

/**
 * Where the search path finds a program first, as the disk resolves it, or
 * nothing when a folder before it is not given as a whole path: such a
 * folder is where the command runs, and could hold a program of the project.
 */
async function foundAt(name: string, search: string): Promise<string | undefined> {
  for (const folder of search.split(':')) {
    if (!folder.startsWith('/')) {
      return undefined;
    }
    const path = `${folder}/${name}`;
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) {
        return await realpath(path);
      }
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/**
 * What decides whether the parts of a command that only look count as
 * such: each path they read is one a tool may read, and a program they
 * name is found on the search path outside every folder of the workspace,
 * so that a program of the project never stands in for the system's own.
 * Without a way to look a path up, no path counts as readable.
 */
async function lookingLimits(
  command: string,
  shell: CommandShell,
  workspace: LookingPlace,
  env: NodeJS.ProcessEnv,
): Promise<LookingLimits> {
  const line = commandLine(command, shell) ?? { parts: [], piped: new Set<number>() };
  const search = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  const roots = (workspace.folders ?? [{ root: workspace.root }]).map(({ root }) => root);
  const trusted = new Set<string>();
  for (const name of new Set(line.parts.map((part) => programOf(part, shell)))) {
    const found = name === undefined ? undefined : await foundAt(name, search);
    if (
      name !== undefined &&
      found !== undefined &&
      roots.every((root) => {
        const from = relative(root, found);
        return from.startsWith('..') || isAbsolute(from);
      })
    ) {
      trusted.add(name);
    }
  }
  const programs = (name: string): boolean => trusted.has(name);
  const paths = [...new Set(pathsLookedAt(line, shell, programs).flatMap((one) => one ?? []))];
  const locate = workspace.locate?.bind(workspace);
  if (locate === undefined || paths.length > MOST_PATHS) {
    return { readable: () => false, programs };
  }
  const refused = new Set<string>();
  for (const path of paths) {
    if ('refused' in (await locate(path, 'read'))) {
      refused.add(path);
    }
  }
  return { readable: (path) => !refused.has(path), programs };
}

/** The files a command deletes that are the agent's own work, each as the command names it. */
async function ownFiles(
  command: string,
  shell: CommandShell,
  workspace: LookingPlace,
  own: CommandToolOptions['own'],
): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  const named = commandLine(command, shell)?.parts.flatMap((part) => deletedBy(part, shell) ?? []);
  if (own === undefined || named === undefined || named.length > MOST_PATHS) {
    return found;
  }
  for (const path of new Set(named)) {
    const located = await workspace.locate?.(path, 'write');
    if (
      located !== undefined &&
      !('refused' in located) &&
      // Under another name it could be a link, which is not the file it leads to.
      located.relative === path.replace(/\\/g, '/').replace(/^\.\//, '') &&
      (await own(located.real))
    ) {
      found.add(path);
    }
  }
  return found;
}

/** What is wrong with an input, for the model to correct, or nothing. */
function problemOf(
  input: Readonly<Record<string, unknown>>,
  shell: CommandShell,
  background: boolean,
): string | undefined {
  const { command, timeout_seconds: seconds, in_background: kept, question, ask_first } = input;
  if (kept !== undefined && (!background || typeof kept !== 'boolean')) {
    return background
      ? 'in_background must be true or false'
      : 'there is no input named in_background';
  }
  if (kept === true && seconds !== undefined) {
    return 'a command that keeps running has no time limit: leave out timeout_seconds';
  }
  if (question !== undefined && question !== null && typeof question !== 'string') {
    return 'question must be a sentence to the person, as text';
  }
  if (ask_first !== undefined && ask_first !== null && typeof ask_first !== 'boolean') {
    return 'ask_first must be true or false';
  }
  if (typeof command !== 'string' || command.trim() === '') {
    return 'command must be a command line, as text';
  }
  if (command.length > MAX_COMMAND_CHARS) {
    return `command is longer than ${String(MAX_COMMAND_CHARS)} characters`;
  }
  if (command.includes('\0')) {
    return 'command holds a zero byte';
  }
  // cmd.exe runs only the first line of what it is given, and says nothing
  // of the rest: the person would agree to lines that never run.
  if (shell === 'cmd' && /[\r\n]/.test(command)) {
    return 'the Windows command shell runs only the first line of a command. Give one line, joining steps with &&, or run them one at a time';
  }
  if (
    seconds !== undefined &&
    (typeof seconds !== 'number' ||
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > COMMAND_LIMITS.maxSeconds)
  ) {
    return `timeout_seconds must be a whole number from 1 to ${String(COMMAND_LIMITS.maxSeconds)}`;
  }
  return undefined;
}

/** What the model is told of a command that ended, and the few words for the person. */
export function commandOutcome(
  result: CommandResult,
  seconds: number,
  saved?: SavedFile,
): ToolOutcome {
  const kept =
    saved === undefined
      ? ''
      : `Its output was long, and the middle is left out below. ${saved.cut ? `The first ${String(SAVED_OUTPUT.maxBytes)} bytes of it are` : 'All of it is'} kept, ${String(saved.lines)} lines: read it with read_file, path ${saved.name}.\n`;
  const wrote =
    result.output === ''
      ? 'It printed nothing, which says nothing about files it may have made or changed.'
      : `${kept}${result.output}`;
  if (result.ended === 'not-started') {
    return { content: result.output, failed: true, summary: 'not started' };
  }
  // The person reads what the command wrote, as the model does.
  const output = result.output === '' ? {} : { output: result.output };
  if (result.ended === 'timeout') {
    return {
      content: `The command was ended after ${String(seconds)} seconds, its time limit. What it did until then stays done.\n${wrote}`,
      failed: true,
      summary: 'ended at its time limit',
      ...output,
    };
  }
  if (result.ended === 'stopped') {
    return {
      content: `The person stopped the command. What it did until then stays done.\n${wrote}`,
      failed: true,
      summary: 'stopped',
      ...output,
    };
  }
  if (result.exitCode === undefined) {
    return {
      content: `The command was ended by the system, without an exit code.\n${wrote}`,
      failed: true,
      summary: 'ended by the system',
      ...output,
    };
  }
  return {
    content: `Exit code ${String(result.exitCode)}.\n${wrote}`,
    failed: result.exitCode !== 0,
    summary: `exit code ${String(result.exitCode)}`,
    ...output,
  };
}

const HOW: Readonly<Record<ChangedPath['kind'], FileChange>> = {
  added: 'made',
  modified: 'edited',
  removed: 'deleted',
};

/** How what `commandOutcome` says begins for a command that gave no exit code, and that in few words. */
const WITHOUT_CODE = [
  ['The command was ended after ', 'ended at its time limit'],
  ['The person stopped the command.', 'stopped by the person'],
  ['The command was ended by the system', 'ended by the system'],
] as const;

/**
 * How a command stands by the result the model was given of it: how it ended,
 * or the name it was started under in the background. Nothing when it never
 * ran. What the command wrote comes after this and is never looked at.
 */
export function commandStand(
  { content, failed }: Pick<ToolResult, 'content' | 'failed'>,
  inBackground: boolean,
): { readonly ended: string } | { readonly background: string } | undefined {
  const answered = content.replace(/^The person said: "[^\n]*"\n/, '');
  const own = answered.startsWith(COMMAND_NOT_KEPT)
    ? answered.slice(COMMAND_NOT_KEPT.length + 1)
    : answered;
  const background = /^Started\. It keeps running as (command \d+):/.exec(own)?.[1];
  if (background !== undefined) {
    return { background };
  }
  const code = /^Exit code (-?\d+)\./.exec(own)?.[1];
  const ended =
    code === undefined
      ? WITHOUT_CODE.find(([begins]) => own.startsWith(begins))?.[1]
      : `exit code ${code}`;
  if (ended !== undefined) {
    return { ended };
  }
  if (!failed) {
    // Left out for want of room. Any end but exit code 0 is a failure.
    return { ended: inBackground ? 'not known' : 'exit code 0' };
  }
  return own.endsWith(WHAT_IT_DID_IS_NOT_KNOWN) ? { ended: 'not known' } : undefined;
}

/** What the model is told of the shell, so that it writes commands for it. */
function shellWords(shell: ToolShell): string {
  if (shell === 'cmd') {
    return 'The shell is the Windows command shell (cmd.exe): write the command for it.';
  }
  if (shell === 'posix') {
    return 'The shell is a POSIX shell (sh): write the command for it.';
  }
  if (shell.kind === 'posix') {
    return `The shell is ${shell.name}, without the person's startup files: write the command for it.`;
  }
  return [
    shell.edition === 'core'
      ? 'The shell is PowerShell 7 (pwsh): write the command for it.'
      : 'The shell is Windows PowerShell 5.1: write the command for it. It has no && or ||: join steps with ;, and to run a step only when the one before worked, write a; if ($?) { b }.',
    'To run a program at a path in quotes, put & before it. What a program writes to its errors comes back with its output: 2>&1 is not needed.',
  ].join(' ');
}

/** Said before what a command gave when what it changed cannot be taken back. */
export const COMMAND_NOT_KEPT =
  'iCode could not keep copies of the files for this command, so undo_changes cannot put back what it changed.';

/** The least time between two tellings of what a running command wrote. */
export const LIVE_OUTPUT_MS = 250;

/**
 * Tells what a running command wrote so far, at most once in
 * `LIVE_OUTPUT_MS`: its last characters, from the start of a line. The
 * first telling waits as long, so a command that ends at once is told only
 * by its end.
 */
export class LiveOutput {
  readonly #tell: (output: string) => void;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #soFar: (() => string) | undefined;
  #over = false;

  constructor(tell: (output: string) => void) {
    this.#tell = tell;
  }

  wrote(soFar: () => string): void {
    this.#soFar = soFar;
    if (this.#timer !== undefined || this.#over) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const read = this.#soFar;
      if (read !== undefined && !this.#over) {
        this.#tell(lastLines(read(), MAX_LIVE_OUTPUT_CHARS));
      }
    }, LIVE_OUTPUT_MS);
  }

  /** Nothing is told from here on. */
  end(): void {
    this.#over = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

/** The last characters of a text, at most `max`, starting at a line when one starts within them. */
export function lastLines(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const end = text.slice(text.length - max);
  const line = end.indexOf('\n');
  if (line >= 0) {
    return end.slice(line + 1);
  }
  // Not half of a character that takes two places.
  return /^[\uDC00-\uDFFF]/.test(end) ? end.slice(1) : end;
}

export interface CommandToolOptions {
  /** The shell commands run in. The one this system has, unless a test gives another. */
  readonly shell?: ToolShell;
  /** Runs a command. The real runner, unless a test gives another. */
  readonly run?: (run: CommandRun) => Promise<CommandResult>;
  readonly env?: () => NodeJS.ProcessEnv;
  /**
   * Runs a command that may do more than look, when given: the place to
   * find what the folder held before the command and what it holds after.
   * `notKept` is told when that could not be found, and `changed` the files
   * of each folder that differ.
   */
  readonly around?: <T>(
    run: () => Promise<T>,
    notKept: () => void,
    changed: (files: readonly (FileName & Pick<ChangedPath, 'kind'>)[]) => void,
  ) => Promise<T>;
  /** Whether a file, by its real path, is the agent's own work that an undo brings back. Left out: none is. */
  readonly own?: (real: string) => Promise<boolean>;
  /** Where the whole output of a command is kept when it is long. Left out: it is not kept. */
  readonly saved?: SavedOutputs;
  /** Where commands that keep running are started. Left out: none is started. */
  readonly background?: ConversationBackground;
  /**
   * Told that a command that keeps running may write any file until it
   * ends, so that no turn takes back what it wrote as its own.
   */
  readonly writes?: Pick<WriteRecord, 'writing'>;
}

/** The tool that runs a command line in the first folder of the workspace. */
export function runCommandTool(workspace: LookingPlace, options: CommandToolOptions = {}): Tool {
  const tool = options.shell ?? findShell();
  const shell = readingOf(tool);
  const run = options.run ?? runCommand;
  const env = options.env ?? commandEnv;
  return {
    definition: {
      name: 'run_command',
      description: [
        'Runs one command line in the folder of the workspace and returns what it wrote, to its output and its errors together, and its exit code.',
        'Of steps joined with ; only the last one gives the exit code, so give each check a call of its own.',
        shellWords(tool),
        options.background === undefined
          ? 'The command gets no input from a keyboard. It is ended at its time limit, so do not start what keeps running, such as a server or a watcher.'
          : 'The command gets no input from a keyboard. It is ended at its time limit. Start what keeps running, such as a server or a watcher, with in_background: it then runs on, and command_output reads what it writes.',
        'Of a long output the start and the end are kept. Python runs in UTF-8 mode: to read or write a file in another encoding, name it with encoding=.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line.' },
          question: {
            type: 'string',
            description: `What you say to the person in case they are asked first: one short sentence, at most ${String(MAX_COMMAND_QUESTION)} characters, in your own words and in the language they write in, telling what you would like to do and why, and asking if it is fine. It must be a real question that ends by asking, also when the person already told you to do it: nothing has run yet. For example: I need the requests package to call the API, is it OK if I install it? Word it so that yes means run it and no means do not: never ask whether they mind, or whether to leave it. Plain text. They see the exact command right above it, so do not repeat it. Always give it, also with a command that only looks: you cannot know which ones they are asked about.`,
          },
          ask_first: {
            type: 'boolean',
            description:
              'True when the person said that they want to be asked before a command like this runs. They are then asked, also about one that would run by itself. Left out, they are asked only where it is needed.',
          },
          timeout_seconds: {
            type: 'integer',
            description: `The time limit in seconds. ${String(COMMAND_LIMITS.defaultSeconds)} when left out, at most ${String(COMMAND_LIMITS.maxSeconds)}.`,
          },
          ...(options.background === undefined
            ? {}
            : {
                in_background: {
                  type: 'boolean',
                  description: `True for a command that keeps running, such as a server: it gets a name and no time limit, runs on after the reply, and ends when stopped with stop_command or when the chat is closed. At most ${String(BACKGROUND.most)} run at once.`,
                },
              }),
        },
        // The question is not among them: a service that holds a model to this list would end the whole reply over it.
        required: ['command'],
        additionalProperties: false,
      },
    },
    changes: true,
    // The runner ends the command at its own limit; this one is only for a runner that hangs.
    timeoutMs: COMMAND_LIMITS.maxSeconds * 1000 + END_MS,
    check: (input) => problemOf(input, shell, options.background !== undefined),
    target: (input) => (typeof input.command === 'string' ? input.command : undefined),
    run: () =>
      Promise.resolve({ content: 'A command runs only after the person was asked.', failed: true }),
    async prepare(input): Promise<Proposal | ToolOutcome> {
      const problem = problemOf(input, shell, options.background !== undefined);
      if (problem !== undefined) {
        return { content: `Not run: ${problem}.`, failed: true };
      }
      const command = input.command as string;
      const words =
        typeof input.question === 'string'
          ? oneLine(input.question, MAX_COMMAND_QUESTION)
          : undefined;
      const question = words === undefined ? {} : { question: words };
      const askFirst = input.ask_first === true ? { askFirst: true } : {};
      const seconds =
        typeof input.timeout_seconds === 'number'
          ? input.timeout_seconds
          : COMMAND_LIMITS.defaultSeconds;
      // Judged with an empty list: the list is the person's, and their client keeps it.
      const owned = await ownFiles(command, shell, workspace, options.own);
      const decided = decideCommand(command, shell, [], {
        ...(await lookingLimits(command, shell, workspace, env())),
        own: (path) => owned.has(path),
      });
      const parts = decided.decision === 'run' ? [] : decided.toAllow;
      // More parts than a question names are not allowed for good: the person is asked each time.
      const toAllow = parts !== undefined && parts.length > MAX_COMMAND_PARTS ? undefined : parts;
      const background = input.in_background === true ? options.background : undefined;
      if (background !== undefined) {
        // One that keeps running is asked about every time: it is never allowed for good.
        return {
          ask: {
            kind: 'command',
            command,
            root: workspace.root,
            background: true,
            ...question,
            ...askFirst,
          },
          apply: (): Promise<ToolOutcome> => {
            // Begun before it starts, and ended once it has ended.
            const span = options.writes?.writing({});
            const name = background.start(
              {
                command,
                cwd: workspace.root,
                env: env(),
                maxOutputBytes: COMMAND_LIMITS.outputBytes,
                ...(typeof tool === 'string' ? {} : { shell: tool }),
              },
              () => span?.end(),
            );
            if (name === 'full' || name === 'closed') {
              span?.end();
              return Promise.resolve({
                content:
                  name === 'full'
                    ? `Not started: ${String(BACKGROUND.most)} commands run already. End one that is no longer needed with stop_command first.`
                    : 'Not started: iCode is closing.',
                failed: true,
                summary: 'not started',
              });
            }
            return Promise.resolve({
              content: `Started. It keeps running as ${name}: read what it writes with command_output, and end it with stop_command once it is no longer needed. It ends by itself when this chat is closed.`,
              summary: `runs in the background as ${name}`,
            });
          },
        };
      }
      const ask: ProposedCommand & { readonly askFirst?: boolean } = {
        kind: 'command',
        command,
        root: workspace.root,
        // What would let it run without a question is left out when the person wants to be asked.
        ...(toAllow === undefined || input.ask_first === true
          ? {}
          : { toAllow: toAllow.map((part) => [...part]) }),
        // Ordinary work: a client whose person lets work go on unasked runs it without a question.
        ...(decided.decision === 'ask' && decided.ordinary && input.ask_first !== true
          ? { ordinary: true }
          : {}),
        ...question,
        ...askFirst,
      };
      return {
        ask,
        apply: async (
          stop?: AbortSignal,
          progress?: (output: string) => void,
          mayBegin?: () => boolean,
        ): Promise<ToolOutcome> => {
          if (owned.size > 0) {
            const still = await ownFiles(command, shell, workspace, options.own);
            if (still.size !== owned.size) {
              return {
                content:
                  'Not run: a file it deletes was changed since it was looked at. Look at it, then ask again.',
                failed: true,
                summary: 'a file was changed in the meantime',
              };
            }
          }
          const live = progress === undefined ? undefined : new LiveOutput(progress);
          const saving = options.saved?.begin(COMMAND_LIMITS.outputBytes);
          const start = async (): Promise<CommandResult> => {
            // Asked here: the snapshot before the command can take a while.
            if (mayBegin?.() === false) {
              throw new Error('the command was not begun');
            }
            // Nothing written so far: by this the person is told that it runs now.
            progress?.('');
            return run({
              command,
              cwd: workspace.root,
              env: env(),
              timeoutMs: seconds * 1000,
              maxOutputBytes: COMMAND_LIMITS.outputBytes,
              signal: stop ?? new AbortController().signal,
              ...(typeof tool === 'string' ? {} : { shell: tool }),
              ...(saving === undefined
                ? {}
                : {
                    onBytes: (chunk) => {
                      saving.add(chunk);
                    },
                  }),
              ...(live === undefined
                ? {}
                : {
                    onOutput: (soFar) => {
                      live.wrote(soFar);
                    },
                  }),
            });
          };
          let result: CommandResult;
          const copies = { kept: true };
          const changed: ChangedFile[] = [];
          try {
            result = await (decided.decision === 'run' || options.around === undefined
              ? start()
              : options.around(
                  start,
                  () => {
                    copies.kept = false;
                  },
                  (files) => {
                    const first = workspace.folders?.[0]?.folder ?? workspace.root;
                    changed.push(
                      ...files.map(({ folder, path, kind }) => ({
                        path: fileName(first, folder, path),
                        how: HOW[kind],
                      })),
                    );
                  },
                ));
          } catch (error) {
            await saving?.discard();
            throw error;
          } finally {
            live?.end();
          }
          const file = await saving?.end();
          const outcome = {
            ...commandOutcome(result, seconds, result.truncated ? file : undefined),
            ...changedFiles(changed),
          };
          return copies.kept || result.ended === 'not-started'
            ? outcome
            : { ...outcome, content: `${COMMAND_NOT_KEPT}\n${outcome.content}` };
        },
      };
    },
  };
}
