import { type CommandRun, type RunningCommand, startCommand } from './commandRunner.js';

// The commands that keep running after the turn that started them, such as
// a server of the project. Each belongs to one conversation and ends when
// that conversation ends, and all of them end when the engine ends. They
// have no time limit: only a stop, or their own end, ends them.

/** The limits of the commands that keep running. */
export const BACKGROUND = {
  /** How many may run at once, in all conversations together. */
  most: 5,
} as const;

/** What a command needs to start in the background: no time limit and no signal of a turn. */
export type BackgroundRun = Omit<CommandRun, 'timeoutMs' | 'signal'>;

interface Entry {
  readonly owner: object;
  readonly running: RunningCommand;
  done: boolean;
}

/** The commands of one engine that keep running. */
export class BackgroundCommands {
  readonly #start: (run: CommandRun) => RunningCommand;
  readonly #all = new Map<string, Entry>();
  #count = 0;

  /** @param start Starts a command: the real runner, unless a test gives another. */
  constructor(start: (run: CommandRun) => RunningCommand = startCommand) {
    this.#start = start;
  }

  /** How many run now. */
  get running(): number {
    let count = 0;
    for (const entry of this.#all.values()) {
      if (!entry.done) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Starts a command that keeps running, for an owner, and returns its name.
   * `undefined` when as many run as may.
   */
  start(owner: object, run: BackgroundRun): string | undefined {
    if (this.running >= BACKGROUND.most) {
      return undefined;
    }
    const running = this.#start({
      ...run,
      // The longest a timer waits, and taken off at once below: it ends
      // only by a stop or by itself.
      timeoutMs: 2 ** 31 - 1,
      signal: new AbortController().signal,
    });
    running.detach();
    this.#count += 1;
    const name = `command ${String(this.#count)}`;
    const entry: Entry = { owner, running, done: false };
    this.#all.set(name, entry);
    void running.ended.then(() => {
      entry.done = true;
    });
    return name;
  }

  /**
   * Ends the commands of an owner, or all of them, and resolves when they
   * have ended. They are let go of: their names name nothing after this.
   */
  async stop(owner?: object): Promise<void> {
    const ending: Promise<unknown>[] = [];
    for (const [name, entry] of this.#all) {
      if (owner === undefined || entry.owner === owner) {
        this.#all.delete(name);
        entry.running.stop();
        ending.push(entry.running.ended);
      }
    }
    await Promise.all(ending);
  }
}
