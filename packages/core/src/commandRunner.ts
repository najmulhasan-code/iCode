import { execFile, spawn } from 'node:child_process';

// Runs one command of the system's shell for a tool, within fixed limits: a
// time limit, a cap on what is kept of its output, no keyboard, and an end
// that takes everything the command started with it.

export interface CommandRun {
  /** The command line, as typed into the system's shell. */
  readonly command: string;
  /** The folder the command starts in. */
  readonly cwd: string;
  /** What the command sees of the environment. */
  readonly env: NodeJS.ProcessEnv;
  /** After this long the command is ended. */
  readonly timeoutMs: number;
  /** The most that is kept of its output, in bytes. */
  readonly maxOutputBytes: number;
  /** Ends the command when it is aborted. */
  readonly signal: AbortSignal;
}

/**
 * How a command ended. `exited`: by itself, with `exitCode`. `timeout`: it
 * ran into the time limit. `stopped`: the signal ended it. `not-started`:
 * the shell could not be started, and `output` says why.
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

/** How long is waited for the last output of a command that has exited. */
const DRAIN_MS = 500;

/**
 * Keeps the start and the end of what a command writes, within a cap: the
 * start says what ran, and the end usually holds the failure.
 */
class CappedOutput {
  readonly #half: number;
  readonly #head: Buffer[] = [];
  #headBytes = 0;
  #tail: Buffer[] = [];
  #tailBytes = 0;
  #dropped = false;

  constructor(maxBytes: number) {
    this.#half = Math.max(1, Math.floor(maxBytes / 2));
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
    const head = Buffer.concat(this.#head).toString('utf8');
    const tail = Buffer.concat(this.#tail).toString('utf8');
    return this.#dropped ? `${head}\n[... output left out here ...]\n${tail}` : head + tail;
  }
}

/**
 * Ends a command and everything it started. On Windows the system's own
 * tool ends the whole tree. Elsewhere the command is the leader of a group
 * of its own, and the group is signalled.
 */
function endTree(pid: number, force: boolean): void {
  if (process.platform === 'win32') {
    // Without force, Windows only asks programs with a window to close.
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // The group is gone already.
  }
}

/**
 * Runs a command and resolves when it has ended and nothing it started is
 * left. It never rejects: every way a command can end is a result.
 */
export function runCommand(run: CommandRun): Promise<CommandResult> {
  return new Promise((resolve) => {
    const output = new CappedOutput(run.maxOutputBytes);
    if (run.signal.aborted) {
      resolve({ ended: 'stopped', output: '', truncated: false });
      return;
    }
    const child = spawn(run.command, {
      cwd: run.cwd,
      env: run.env,
      shell: true,
      // Nobody is at its keyboard: a command that asks a question reads the end of input.
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // A group of its own, so that the whole group can be ended.
      detached: process.platform !== 'win32',
    });
    let ended: CommandResult['ended'] = 'exited';
    let done = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CommandResult): void => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(limit);
      clearTimeout(force);
      clearTimeout(drain);
      run.signal.removeEventListener('abort', stop);
      resolve(result);
    };
    const end = (why: 'timeout' | 'stopped'): void => {
      if (ended !== 'exited' || child.pid === undefined) {
        return;
      }
      ended = why;
      endTree(child.pid, false);
      const { pid } = child;
      force = setTimeout(() => {
        endTree(pid, true);
      }, GRACE_MS);
    };
    const stop = (): void => {
      end('stopped');
    };
    const limit = setTimeout(() => {
      end('timeout');
    }, run.timeoutMs);
    run.signal.addEventListener('abort', stop, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      output.add(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output.add(chunk);
    });
    child.on('error', (error) => {
      finish({
        ended: 'not-started',
        output: `The command could not be started: ${error.message}`,
        truncated: false,
      });
    });
    let exitCode: number | null = null;
    const result = (): CommandResult => ({
      ended,
      ...(ended === 'exited' && exitCode !== null ? { exitCode } : {}),
      output: output.text(),
      truncated: output.truncated,
    });
    child.on('exit', (code) => {
      exitCode = code;
      // What the command started and left behind is ended with it.
      if (child.pid !== undefined) {
        endTree(child.pid, true);
      }
      // Something it started may still hold its output open: that is not waited for long.
      drain = setTimeout(() => {
        finish(result());
      }, DRAIN_MS);
    });
    child.on('close', () => {
      finish(result());
    });
  });
}
