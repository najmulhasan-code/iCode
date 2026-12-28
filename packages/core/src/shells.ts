import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { CommandShell } from './commandRules.js';

// The shell a command runs in. On Windows: PowerShell, the shell Windows
// gives a person today, when it is found; the Windows command shell
// (cmd.exe) when it is not. On macOS and Linux: the person's own shell when
// it is bash or zsh, else bash, else the system's sh. Never with the
// person's startup files: their settings must not change what a command does.
//
// Each program is found at a whole path, never by its name alone: Windows
// looks for a bare name in the folder a program starts in before anywhere
// else, and that folder is the project, where any file may lie.

/** PowerShell, found at a whole path. `core`: PowerShell 7 (pwsh). `desktop`: Windows PowerShell 5.1. */
export interface PowerShell {
  readonly kind: 'powershell';
  readonly path: string;
  readonly edition: 'core' | 'desktop';
}

/** bash or zsh, found at a whole path. */
export interface PosixShell {
  readonly kind: 'posix';
  readonly path: string;
  readonly name: 'bash' | 'zsh';
}

/**
 * The shell a command tool runs its commands in. `posix` and `cmd` alone:
 * the shell the system starts for a command line, sh or cmd.exe.
 */
export type ToolShell = Exclude<CommandShell, 'powershell'> | PowerShell | PosixShell;

/** The name of the shell, as a person knows it. */
export function shellName(shell: ToolShell): string {
  if (shell === 'cmd') {
    return 'cmd';
  }
  if (shell === 'posix') {
    return 'sh';
  }
  return shell.kind === 'powershell' ? 'PowerShell' : shell.name;
}

/** The shell a command is read for, to decide whether it may run unasked. */
export function readingOf(shell: ToolShell): CommandShell {
  return typeof shell === 'string' ? shell : shell.kind;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A value of the environment by its name, which Windows compares without case. */
function valueOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((one) => one.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** A path that names a drive or a shared folder: a path of the current drive could point into the project. */
function whole(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]/.test(path);
}

const found = new Map<string, ToolShell>();

/** bash or zsh by the name of a whole path, or nothing. */
function bashOrZsh(path: string | undefined): PosixShell['name'] | undefined {
  if (path === undefined || !posix.isAbsolute(path)) {
    return undefined;
  }
  const name = posix.basename(path);
  return name === 'bash' || name === 'zsh' ? name : undefined;
}

function findPosix(env: NodeJS.ProcessEnv, exists: (path: string) => boolean): ToolShell {
  const own = env.SHELL;
  const name = bashOrZsh(own);
  if (own !== undefined && name !== undefined && exists(own)) {
    return { kind: 'posix', path: own, name };
  }
  return exists('/bin/bash') ? { kind: 'posix', path: '/bin/bash', name: 'bash' } : 'posix';
}

/**
 * The shell commands run in: on Windows PowerShell 7 when a folder of the
 * search path holds it, else Windows PowerShell 5.1 from the folder of
 * Windows, else the Windows command shell; a POSIX shell everywhere else.
 */
export function findShell(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = isFile,
): ToolShell {
  if (platform !== 'win32') {
    const key = `posix\0${env.SHELL ?? ''}`;
    const known = exists === isFile ? found.get(key) : undefined;
    if (known !== undefined) {
      return known;
    }
    const shell = findPosix(env, exists);
    if (exists === isFile) {
      found.set(key, shell);
    }
    return shell;
  }
  const search = valueOf(env, 'PATH') ?? '';
  const system = valueOf(env, 'SYSTEMROOT') ?? '';
  const programs = valueOf(env, 'PROGRAMFILES') ?? '';
  const key = `${search}\0${system}\0${programs}`;
  const known = exists === isFile ? found.get(key) : undefined;
  if (known !== undefined) {
    return known;
  }
  let shell: ToolShell = 'cmd';
  const folders = search.split(';').map((folder) => folder.trim().replace(/^"(.*)"$/, '$1'));
  // Its own folder as well, for an install that did not add itself to the search path.
  const core = [...folders, ...(programs === '' ? [] : [win32.join(programs, 'PowerShell', '7')])]
    .filter(whole)
    .map((folder) => win32.join(folder, 'pwsh.exe'))
    .find(exists);
  const desktop = whole(system)
    ? win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : undefined;
  if (core !== undefined) {
    shell = { kind: 'powershell', path: core, edition: 'core' };
  } else if (desktop !== undefined && exists(desktop)) {
    shell = { kind: 'powershell', path: desktop, edition: 'desktop' };
  }
  if (exists === isFile) {
    found.set(key, shell);
  }
  return shell;
}

/**
 * What comes before a command. Progress bars are not drawn: nobody watches
 * them. Text leaves as UTF-8: without a console, PowerShell writes in the
 * old code page of the system, where letters beyond English are lost.
 */
const SETUP =
  "$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8";

/**
 * What comes after it. PowerShell ends with 1 when a program it ran
 * failed, whatever code the program gave: this passes the program's own
 * code on, and 0 or 1 after a command of PowerShell itself. A program that
 * wrote to its errors under `2>&1` leaves a failure behind without failing
 * itself: its own code, 0, is passed on. One gap stays: when a command of
 * PowerShell fails after a program that failed, the program's code is
 * passed on, which still tells a failure.
 */
const END =
  "if ($?) { exit 0 } elseif ($LASTEXITCODE) { exit $LASTEXITCODE } elseif ($Error.Count -gt 0 -and $Error[0].FullyQualifiedErrorId -eq 'NativeCommandError') { exit 0 } else { exit 1 }";

/**
 * The arguments that start PowerShell for one command: no profile, no
 * questions, no banner. Scripts may run in this one process: programs such
 * as npm start through a script of PowerShell, which the setting of a new
 * Windows refuses. A policy that an administrator set still wins, and the
 * policy is no boundary of safety: what may run is decided before, by the
 * person. The empty line keeps the end apart from a last line that
 * continues onto the next.
 */
export function powerShellArgs(command: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `${SETUP}\n${command}\n\n${END}`,
  ];
}

/**
 * The arguments that start bash or zsh for one command, without the
 * person's startup files. zsh reads /etc/zshenv all the same: no option
 * turns that off. The two dashes end the shell's own options, so a command
 * that starts with a dash or a plus is run, not read as one.
 */
export function posixArgs(shell: PosixShell, command: string): string[] {
  return shell.name === 'zsh'
    ? ['-f', '-c', '--', command]
    : ['--noprofile', '--norc', '-c', '--', command];
}

/** The program and arguments that run one command in a shell found here. */
export function shellArgs(shell: PowerShell | PosixShell, command: string): string[] {
  return shell.kind === 'powershell' ? powerShellArgs(command) : posixArgs(shell, command);
}
