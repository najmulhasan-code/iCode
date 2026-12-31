import type { Tool } from './agentLoop.js';

/** A message the person sent while a reply was being written. */
export interface SentMessage {
  /** Counted from one in its conversation. The model and the client know it by this. */
  readonly number: number;
  /** What the person wrote, unchanged. */
  readonly text: string;
}

/**
 * The messages a person sends into a conversation that is working. Each
 * waits until the model can read it, between two steps. One that asks for a
 * job of its own is then kept as next, and is started by the client once
 * the running turn has ended.
 */
export class SentMessages {
  #count: number;
  #open = false;
  #unread: SentMessage[] = [];
  /** What the model has read in the running turn. */
  #read: SentMessage[] = [];
  #next: SentMessage[] = [];
  readonly #kept = new Set<number>();
  /** Of those, the ones the person took back. */
  readonly #taken = new Set<number>();
  /** Those the person took back since the model was last told. */
  #back: number[] = [];

  /** @param last The highest number the conversation holds already. */
  constructor(last = 0) {
    this.#count = last;
  }

  /** The number of the message sent last. */
  get last(): number {
    return this.#count;
  }

  /** Every message that was ever kept as next, by its number, also when it no longer is. */
  get kept(): ReadonlySet<number> {
    return this.#kept;
  }

  /** Every message that was kept as next and that the person took back. */
  get taken(): ReadonlySet<number> {
    return this.#taken;
  }

  #tookBack(numbers: readonly number[]): void {
    for (const number of numbers) {
      this.#taken.add(number);
      this.#back.push(number);
    }
  }

  /** A turn begins: messages are taken from here on. */
  begin(): void {
    this.#open = true;
  }

  /**
   * The turn is over, and no more is taken. What was not read is let go: the
   * client has it, and starts the next turn with it. What is kept as next
   * stays only when the turn came to its own end, and goes back to the
   * person otherwise.
   */
  end(byItself: boolean): void {
    this.#open = false;
    this.#unread = [];
    this.#read = [];
    if (!byItself) {
      this.#tookBack(this.#next.map(({ number }) => number));
      this.#next = [];
    }
  }

  /** Takes a message, and gives its number, or nothing when no turn is running. */
  add(text: string): number | undefined {
    if (!this.#open) {
      return undefined;
    }
    this.#count += 1;
    this.#unread.push({ number: this.#count, text });
    return this.#count;
  }

  /** Whether a turn is running. */
  get open(): boolean {
    return this.#open;
  }

  /** Whether the person wrote something the model has not read. */
  get waiting(): boolean {
    return this.#unread.length > 0;
  }

  /** What has not been read, in order. It counts as read from here on. */
  read(): readonly SentMessage[] {
    const now = this.#unread;
    this.#unread = [];
    this.#read.push(...now);
    return now;
  }

  /**
   * Takes out a message that was not read, or that is kept as next. Says
   * whether there was one. The person took it back, unless it `starts`.
   */
  take(number: number, starts = false): boolean {
    const others = (list: SentMessage[]): SentMessage[] =>
      list.filter((message) => message.number !== number);
    const before = this.#unread.length + this.#next.length;
    if (!starts && this.#next.some((message) => message.number === number)) {
      this.#tookBack([number]);
    }
    // One the model has read already cannot be kept as next again.
    this.#read = others(this.#read);
    this.#unread = others(this.#unread);
    this.#next = others(this.#next);
    return this.#unread.length + this.#next.length < before;
  }

  /** What the person took back of what was kept, for the model to be told. Each is given once. */
  takenBack(): readonly number[] {
    return this.#back.splice(0);
  }

  /** Keeps a message that was read as next. Says whether it is there now. */
  keep(number: number): boolean {
    if (this.#next.some((message) => message.number === number)) {
      return true;
    }
    const message = this.#read.find((read) => read.number === number);
    if (message === undefined) {
      return false;
    }
    this.#next.push(message);
    this.#kept.add(number);
    return true;
  }

  /** Takes a message out of what is next. Says whether it was there. */
  drop(number: number): boolean {
    const before = this.#next.length;
    this.#next = this.#next.filter((message) => message.number !== number);
    return this.#next.length < before;
  }
}

/** The answer to a request whose tool was stopped while it ran. */
export const STOPPED_DURING =
  'Stopped by the person while it ran. What it had done until then is not known.';

/** The name of the tool that keeps a message for later. */
export const DO_NEXT = 'do_next';

/**
 * The tool by which the model says that a message sent while it worked is a
 * job of its own, for after this one.
 */
export function doNextTool(
  sent: SentMessages,
  told: (number: number, state: 'next' | 'dropped') => void,
): Tool {
  return {
    definition: {
      name: DO_NEXT,
      description:
        'Keeps a message the person sent while you worked as the next task. Use it when the message asks for a separate job that is to wait until this one is done, such as "after this, update the README". The job then starts by itself with their exact words, so do not start on it now: say in a few words that you will do it next, and go on. Anything that changes, corrects or stops what you are doing, and any question, you act on at once, without this tool. With drop you take a message out again, when the person no longer wants it.',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'integer', description: 'The number of the message.' },
          drop: { type: 'boolean', description: 'True to take it out again.' },
        },
        required: ['message'],
        additionalProperties: false,
      },
    },
    changes: false,
    check: ({ message, drop }) =>
      typeof message !== 'number' || !Number.isSafeInteger(message)
        ? 'message must be the number of a message'
        : drop !== undefined && typeof drop !== 'boolean'
          ? 'drop must be true or false'
          : undefined,
    // Nothing is waited for: once it is kept, its answer says so also when the person stops.
    run: (input) => {
      const number = input.message as number;
      const drop = input.drop === true;
      if (!(drop ? sent.drop(number) : sent.keep(number))) {
        return Promise.resolve({
          content: drop
            ? `Message ${String(number)} is not kept as a next task.`
            : `There is no message ${String(number)} that was sent during this task.`,
          failed: true,
        });
      }
      told(number, drop ? 'dropped' : 'next');
      return Promise.resolve({
        content: drop
          ? `Message ${String(number)} is no longer a next task.`
          : `Message ${String(number)} starts by itself as its own task once this one is done.`,
      });
    },
  };
}
