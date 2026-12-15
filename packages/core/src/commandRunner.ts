import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { quietPipes } from './childPipes.js';
import { type PosixShell, type PowerShell, shellArgs } from './shells.js';

// Runs one command of the system's shell for a tool, within fixed limits: a
// time limit, a cap on what is kept of its output, no keyboard, and an end
// that takes what the command started with it, as far as the system allows.
//
// What the end reaches. On macOS and Linux the command leads a process
// group of its own and the group is signalled, at a stop, at the time limit
// and when the command exits: a program that moved itself out of the group
// is not reached. On Windows the tree of the command is ended at a stop and
// at the time limit, while the command is alive: what it left running when
// it exited by itself is not reached, because the number of a process that
// has exited may already name another. In both cases a program that stays
// behind loses the pipe it wrote its output to.

export interface CommandRun {
  /** The command line, as typed into the system's shell. */
  readonly command: string;
  /** The folder the command starts in. */
  readonly cwd: string;
  /** What the command sees of the environment. */
  readonly env: NodeJS.ProcessEnv;
  /** After this long the command is ended. A whole number of milliseconds, at least 1. */
  readonly timeoutMs: number;
  /** The most that is kept of its output, in bytes. A whole number, at least 16. */
  readonly maxOutputBytes: number;
  /** Ends the command when it is aborted. */
  readonly signal: AbortSignal;
  /**
   * Told each time the command writes, with a way to read what is kept of
   * its output so far. Reading is left to the listener, which may do it
   * less often.
   */
  readonly onOutput?: (soFar: () => string) => void;
  /** Given each piece the command writes, whole and as bytes, before anything is left out. */
  readonly onBytes?: (chunk: Buffer) => void;
  /** The shell to run it in, found at a whole path. Left out: the system's shell, cmd.exe or sh. */
  readonly shell?: PowerShell | PosixShell;
}

/**
 * How a command ended. `exited`: by itself, with `exitCode`. `timeout`: it
 * ran into the time limit. `stopped`: the signal ended it. `not-started`:
 * it could not be started, and `output` says why.
 */
export interface CommandResult {
  readonly ended: 'exited' | 'timeout' | 'stopped' | 'not-started';
  /** Left out when the command did not end by itself, or a signal of the system ended it. */
  readonly exitCode?: number;
  /** What it wrote, to its output and its errors together, in the order it arrived here. */
  readonly output: string;
  /** Whether the middle of the output was left out to stay within the cap. */
  readonly truncated: boolean;
}

/** How long a command that was told to end is given before it is ended by force. */
const GRACE_MS = 2000;

/** How long is waited for a command to be gone after it was ended by force. */
const GONE_MS = 3000;

/** How long is waited for the last output of a command that has exited. */
const DRAIN_MS = 500;

/** The longest time a timer of the system can wait. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const MARKER = '\n[... output left out here ...]\n';

/** Whether a byte continues a character of more than one byte. */
function continues(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/**
 * Keeps the start and the end of what a command writes, within a cap: the
 * start says what ran, and the end usually holds the failure.
 */
export class CappedOutput {
  readonly #half: number;
  readonly #head: Buffer[] = [];
  #headBytes = 0;
  readonly #tail: Buffer[] = [];
  #tailBytes = 0;
  #dropped = false;

  constructor(maxBytes: number) {
    this.#half = Math.floor(maxBytes / 2);
  }

  add(chunk: Buffer): void {
    let rest = chunk;
    if (this.#headBytes < this.#half) {
      const take = rest.subarray(0, this.#half - this.#headBytes);
      this.#head.push(take);
      this.#headBytes += take.length;
      rest = rest.subarray(take.length);
    }
    if (rest.length === 0) {
      return;
    }
    this.#tail.push(rest);
    this.#tailBytes += rest.length;
    // The end is kept: what no longer fits is let go from the front of it.
    while (this.#tailBytes > this.#half) {
      const first = this.#tail[0];
      if (first === undefined) {
        break;
      }
      const over = this.#tailBytes - this.#half;
      this.#dropped = true;
      if (first.length <= over) {
        this.#tail.shift();
        this.#tailBytes -= first.length;
      } else {
        this.#tail[0] = first.subarray(over);
        this.#tailBytes -= over;
      }
    }
  }

  get truncated(): boolean {
    return this.#dropped;
  }

  text(): string {
    const head = Buffer.concat(this.#head);
    const tail = Buffer.concat(this.#tail);
    if (!this.#dropped) {
      // Nothing is missing, so no character is cut where the two meet.
      return Buffer.concat([head, tail]).toString('utf8');
    }
    // A character cut at the gap is left out whole, on either side of it.
    let end = head.length;
    while (end > 0 && continues(head[end - 1])) {
      end -= 1;
    }
    const lead = head[end - 1];
    if (end > 0 && lead !== undefined && lead >= 0xc0) {
      const needs = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      end = head.length - (end - 1) >= needs ? head.length : end - 1;
    }
    let start = 0;
    while (continues(tail[start])) {
      start += 1;
    }
    return `${head.subarray(0, end).toString('utf8')}${MARKER}${tail.subarray(start).toString('utf8')}`;
  }
}

/**
 * Ends a command that is alive, and what it started. On Windows the
 * system's own tool ends the tree. Elsewhere the command leads a group of
 * its own, and the group is signalled.
 */
function endTree(child: ChildProcess, pid: number, force: boolean): void {
  if (process.platform === 'win32') {
    // Without force, Windows only asks programs with a window to close.
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    if (force) {
      // By its handle, which names this command and no other, should the tool fail.
      child.kill();
    }
    return;
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // The group is gone already.
  }
}

function isLimit(value: number, least: number): boolean {
  return Number.isSafeInteger(value) && value >= least;
}

/** A command that was started, and ways to change how it is ended. */
export interface RunningCommand {
  /** Resolves when the command has ended. It never rejects: every way a command can end, or fail to start, is a result. */
  readonly ended: Promise<CommandResult>;
  /**
   * From now on neither its time limit nor its signal ends the command:
   * only `stop`, or its own end. Says whether it was still running.
   */
  detach(): boolean;
  /** Ends the command and what it started, as its signal does. */
  stop(): void;
  /** The number the system gave the command's process, once it started. */
  readonly pid: number | undefined;
}

/**
 * Runs a command and resolves when it has ended. It never rejects: every
 * way a command can end, or fail to start, is a result.
 */
export function runCommand(run: CommandRun): Promise<CommandResult> {
  return startCommand(run).ended;
}

/** Starts a command, and gives ways to change how it is ended while it runs. */
export function startCommand(run: CommandRun): RunningCommand {
  let detach = (): boolean => false;
  let stopNow = (): void => undefined;
  let pid: number | undefined;
  const whenEnded = new Promise<CommandResult>((resolve) => {
    const notStarted = (why: string): void => {
      resolve({
        ended: 'not-started',
        output: `The command could not be started: ${why}`,
        truncated: false,
      });
    };
    if (!isLimit(run.timeoutMs, 1) || !isLimit(run.maxOutputBytes, 16)) {
      notStarted('its limits are not valid.');
      return;
    }
    if (run.signal.aborted) {
      resolve({ ended: 'stopped', output: '', truncated: false });
      return;
    }
    const output = new CappedOutput(run.maxOutputBytes);
    let child: ChildProcess;
    try {
      const options = {
        cwd: run.cwd,
        // The Windows shell looks for a program in the folder it runs in
        // before anywhere else, so a file of the project named like a
        // known program would run in its place. This tells it not to.
        env:
          process.platform === 'win32'
            ? { ...run.env, NoDefaultCurrentDirectoryInExePath: '1' }
            : run.env,
        // Nobody is at its keyboard: a command that asks a question reads the end of input.
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // A group of its own, so that the whole group can be ended.
        detached: process.platform !== 'win32',
      };
      child =
        run.shell === undefined
          ? spawn(run.command, { ...options, shell: true })
          : spawn(run.shell.path, shellArgs(run.shell, run.command), options);
    } catch (error) {
      // Some commands are refused before anything starts: one that holds a zero byte, for one.
      notStarted(error instanceof Error ? error.message : 'it was refused.');
      return;
    }
    quietPipes(child);
    pid = child.pid;
    let ended: CommandResult['ended'] = 'exited';
    let exited = false;
    let exitCode: number | null = null;
    let done = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (run: () => void, ms: number): void => {
      timers.push(setTimeout(run, ms));
    };
    const finish = (result: CommandResult): void => {
      if (done) {
        return;
      }
      done = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      run.signal.removeEventListener('abort', stop);
      // A program that stayed behind writes to nothing from here on.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(result);
    };
    const result = (): CommandResult => ({
      ended,
      ...(ended === 'exited' && exitCode !== null ? { exitCode } : {}),
      output: output.text(),
      truncated: output.truncated,
    });
    const end = (why: 'timeout' | 'stopped'): void => {
      const { pid } = child;
      // A command that has exited is not ended again: its number may name another by now.
      if (exited || done || ended !== 'exited' || pid === undefined) {
        return;
      }
      ended = why;
      endTree(child, pid, false);
      later(() => {
        if (!exited) {
          endTree(child, pid, true);
        }
        // Whatever became of it, the wait ends.
        later(() => {
          finish(result());
        }, GONE_MS);
      }, GRACE_MS);
    };
    function stop(): void {
      end('stopped');
    }
    const limit = setTimeout(
      () => {
        end('timeout');
      },
      Math.min(run.timeoutMs, MAX_TIMER_MS),
    );
    timers.push(limit);
    run.signal.addEventListener('abort', stop, { once: true });
    detach = () => {
      if (done || exited || ended !== 'exited') {
        return false;
      }
      clearTimeout(limit);
      run.signal.removeEventListener('abort', stop);
      return true;
    };
    stopNow = stop;

    const soFar = (): string => output.text();
    const wrote = (chunk: Buffer): void => {
      try {
        run.onBytes?.(chunk);
      } catch {
        // A listener that fails changes nothing of the command.
      }
      try {
        run.onOutput?.(soFar);
      } catch {
        // A listener that fails changes nothing of the command.
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      output.add(chunk);
      wrote(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output.add(chunk);
      wrote(chunk);
    });
    child.on('error', (error) => {
      if (child.pid === undefined) {
        finish({
          ended: 'not-started',
          output: `The command could not be started: ${error.message}`,
          truncated: false,
        });
      }
    });
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      // What the command left running is ended with it, where its group still names it.
      if (process.platform !== 'win32' && child.pid !== undefined) {
        endTree(child, child.pid, true);
      }
      // Something it started may still hold its output open: that is not waited for long.
      later(() => {
        finish(result());
      }, DRAIN_MS);
    });
    child.on('close', () => {
      finish(result());
    });
  });
  return {
    ended: whenEnded,
    detach: () => detach(),
    stop: () => {
      stopNow();
    },
    get pid() {
      return pid;
    },
  };
}
