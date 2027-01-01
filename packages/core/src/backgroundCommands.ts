import type { ChildProcess } from 'node:child_process';
import { startGuard } from './commandGuard.js';
import {
  type CommandResult,
  type CommandRun,
  type RunningCommand,
  startCommand,
} from './commandRunner.js';

// The commands that keep running after the turn that started them, such as
// a server of the project. Each belongs to one conversation and ends when
// that conversation ends, and all of them end when the engine ends. They
// have no time limit: only a stop, or their own end, ends them.

/** The limits of the commands that keep running. */
export const BACKGROUND = {
  /** How many may run at once, in all conversations together. */
  most: 5,
  /** The most of what a command wrote and was not read yet that is kept, in bytes: the newest. */
  unreadBytes: 30_000,
} as const;

/** What a command needs to start in the background: no time limit and no signal of a turn. */
export type BackgroundRun = Omit<CommandRun, 'timeoutMs' | 'signal' | 'onBytes' | 'onOutput'>;

/** What a command wrote since it was last read, and how it stands. */
export interface BackgroundRead {
  /** Its end, once it has ended. */
  readonly result?: CommandResult;
  /** What it wrote since it was last read, the newest part when it was more than is kept. */
  readonly text: string;
  /** How many bytes it wrote since then that are left out, before `text`. */
  readonly skipped: number;
}

/** What it wrote that was not read yet: the newest of it, and how much of it was let go. */
class Unread {
  #chunks: Buffer[] = [];
  #bytes = 0;
  #skipped = 0;

  add(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    while (this.#bytes > BACKGROUND.unreadBytes) {
      const first = this.#chunks[0];
      if (first === undefined) {
        break;
      }
      const over = this.#bytes - BACKGROUND.unreadBytes;
      const gone = Math.min(over, first.length);
      if (gone === first.length) {
        this.#chunks.shift();
      } else {
        this.#chunks[0] = first.subarray(gone);
      }
      this.#bytes -= gone;
      this.#skipped += gone;
    }
  }

  take(): { text: string; skipped: number } {
    let bytes = Buffer.concat(this.#chunks);
    let skipped = this.#skipped;
    // A character the cut at the front left in part is left out whole.
    let start = 0;
    while (skipped > 0 && start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) {
      start += 1;
    }
    bytes = bytes.subarray(start);
    skipped += start;
    // A character not yet whole at the end waits for its next part.
    let end = bytes.length;
    let back = 0;
    while (back < 3 && end - back - 1 >= 0 && ((bytes[end - back - 1] ?? 0) & 0xc0) === 0x80) {
      back += 1;
    }
    const lead = bytes[end - back - 1];
    if (lead !== undefined && lead >= 0xc0) {
      const needs = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      if (back + 1 < needs) {
        end -= back + 1;
      }
    }
    const rest = bytes.subarray(end);
    this.#chunks = rest.length === 0 ? [] : [Buffer.from(rest)];
    this.#bytes = rest.length;
    this.#skipped = 0;
    return { text: bytes.subarray(0, end).toString('utf8'), skipped };
  }
}

interface Entry {
  readonly owner: object;
  readonly running: RunningCommand;
  readonly unread: Unread;
  result: CommandResult | undefined;
}

/** The commands of one engine that keep running. */
export class BackgroundCommands {
  readonly #start: (run: CommandRun) => RunningCommand;
  readonly #all = new Map<string, Entry>();
  #count = 0;
  #closed = false;

  readonly #guard: (pid: number | undefined) => Pick<ChildProcess, 'kill'> | undefined;

  /**
   * @param start Starts a command: the real runner, unless a test gives another.
   * @param guard Starts what ends a command when the engine is gone: the real guard, unless a test gives another.
   */
  constructor(
    start: (run: CommandRun) => RunningCommand = startCommand,
    guard: (pid: number | undefined) => Pick<ChildProcess, 'kill'> | undefined = startGuard,
  ) {
    this.#start = start;
    this.#guard = guard;
  }

  /** How many run now. */
  get running(): number {
    let count = 0;
    for (const entry of this.#all.values()) {
      if (entry.result === undefined) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Starts a command that keeps running, for an owner, and returns its name:
   * `command N`. Instead `full` when as many run as may, and `closed` once
   * all were ended for good. `ended` is told once when the command has
   * ended, however it ends.
   */
  start(owner: object, run: BackgroundRun, ended?: () => void): string {
    if (this.#closed) {
      return 'closed';
    }
    if (this.running >= BACKGROUND.most) {
      return 'full';
    }
    const unread = new Unread();
    const running = this.#start({
      ...run,
      // The longest a timer waits, and taken off at once below: it ends
      // only by a stop or by itself.
      timeoutMs: 2 ** 31 - 1,
      signal: new AbortController().signal,
      onBytes: (chunk) => {
        unread.add(chunk);
      },
    });
    running.detach();
    // Ends it should the engine be ended by force; let go first once it has ended.
    const guard = this.#guard(running.pid);
    this.#count += 1;
    const name = `command ${String(this.#count)}`;
    const entry: Entry = { owner, running, unread, result: undefined };
    this.#all.set(name, entry);
    void running.ended.then((result) => {
      guard?.kill();
      entry.result = result;
      ended?.();
    });
    return name;
  }

  /**
   * What a command of an owner wrote since it was last read, and how it
   * stands; `undefined` for a name that names none of theirs. Waits up to
   * `waitMs` for the command to end, and less when `signal` is aborted.
   * A command that has ended is let go of once it was read.
   */
  async read(
    owner: object,
    name: string,
    waitMs = 0,
    signal?: AbortSignal,
  ): Promise<BackgroundRead | undefined> {
    const entry = this.#all.get(name);
    if (entry?.owner !== owner) {
      return undefined;
    }
    if (entry.result === undefined && waitMs > 0 && signal?.aborted !== true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let quit = (): void => undefined;
      await Promise.race([
        entry.running.ended,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          quit = resolve;
          signal?.addEventListener('abort', quit, { once: true });
        }),
      ]);
      clearTimeout(timer);
      signal?.removeEventListener('abort', quit);
    }
    // A read the turn stopped is not given to anyone: what is new stays for the next.
    if (signal?.aborted === true) {
      return { text: '', skipped: 0 };
    }
    // Its end is known once its promise was settled: the last of what it wrote is in by then.
    const result = entry.result;
    if (result !== undefined) {
      this.#all.delete(name);
    }
    return { ...(result === undefined ? {} : { result }), ...entry.unread.take() };
  }

  /**
   * Ends a command of an owner, waits until it has ended, and gives what it
   * wrote since it was last read; `undefined` for a name that names none of theirs.
   */
  async stopOne(owner: object, name: string): Promise<BackgroundRead | undefined> {
    const entry = this.#all.get(name);
    if (entry?.owner !== owner) {
      return undefined;
    }
    entry.running.stop();
    await entry.running.ended;
    // Ended meanwhile with its conversation, it is still told as this stop ended it.
    if (this.#all.get(name) === entry) {
      this.#all.delete(name);
    }
    return {
      ...(entry.result === undefined ? {} : { result: entry.result }),
      ...entry.unread.take(),
    };
  }

  /**
   * Ends the commands of an owner, or all of them, and resolves when they
   * have ended. They are let go of: their names name nothing after this.
   * Once all were ended, no command starts any more. Gives whether any of
   * them still ran.
   */
  async stop(owner?: object): Promise<boolean> {
    if (owner === undefined) {
      this.#closed = true;
    }
    const ending: Promise<unknown>[] = [];
    let ran = false;
    for (const [name, entry] of this.#all) {
      if (owner === undefined || entry.owner === owner) {
        ran ||= entry.result === undefined;
        this.#all.delete(name);
        entry.running.stop();
        ending.push(entry.running.ended);
      }
    }
    await Promise.all(ending);
    return ran;
  }
}

/** The commands that keep running, as one conversation sees them: its own only. */
export interface ConversationBackground {
  start(run: BackgroundRun, ended?: () => void): string;
  read(name: string, waitMs?: number, signal?: AbortSignal): Promise<BackgroundRead | undefined>;
  stop(name: string): Promise<BackgroundRead | undefined>;
}

/** The commands of an engine, as the conversation of an owner sees them. */
export function backgroundOf(all: BackgroundCommands, owner: object): ConversationBackground {
  return {
    start: (run, ended) => all.start(owner, run, ended),
    read: (name, waitMs, signal) => all.read(owner, name, waitMs, signal),
    stop: (name) => all.stopOne(owner, name),
  };
}
