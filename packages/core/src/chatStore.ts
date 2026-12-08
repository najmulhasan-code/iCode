import { Worker } from 'node:worker_threads';
import { type StorageRefusal, StorageRefused } from './storage.js';

// The engine's side of the database of saved chats.
//
// All work on the database runs in one worker thread, so that a slow disk
// never holds up the engine. The engine asks for named operations only;
// it never sends a statement of SQL. Each answer says what became of the
// operation: done with its value, or busy, failed or unknown.
//
// How much may wait is bounded here, before anything is sent: a queue
// between two threads has no bound of its own. Some room is kept for the
// operations that end or remove something, so that load never stops those.
//
// When the worker stops on its own, every operation it was given is
// answered unknown: it may or may not have been done. A new worker is
// started for the next operation, and only once the old one has exited.

/** The operations the worker knows, with what each gives back. */
export interface ChatOps {
  /** The size of the database with its log, in bytes. */
  size: { bytes: number };
  /** Copies what the log holds into the database, as far as no reader is in the way. */
  checkpoint: { done: boolean };
}
export type ChatOp = keyof ChatOps;

/** What became of an operation. */
export type ChatOutcome<T> =
  | { readonly outcome: 'done'; readonly value: T }
  /** Not taken, or the database was held by another connection: nothing was done. */
  | { readonly outcome: 'busy' }
  /** It failed: nothing was done. */
  | { readonly outcome: 'failed' }
  /** The worker stopped before it answered: it may have been done. */
  | { readonly outcome: 'unknown' }
  /** The store was closed: nothing was done. */
  | { readonly outcome: 'closed' };

/** What the worker is given when it starts. */
export interface WorkerStart {
  readonly root: string;
  readonly platform: string;
}
/** A request to the worker. */
export type WorkerRequest = { readonly id: number; readonly op: ChatOp } | { readonly close: true };
/** What the worker posts. */
export type WorkerMessage =
  | { readonly open: string }
  | { readonly refused: StorageRefusal }
  | { readonly id: number; readonly outcome: 'done'; readonly value: unknown }
  | { readonly id: number; readonly outcome: 'busy' | 'failed' };

/** The part of a worker thread the store uses. Replaced in tests. */
export interface WorkerLike {
  postMessage(message: WorkerRequest): void;
  on(event: 'message', listener: (message: WorkerMessage) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

export const CHAT_STORE_LIMITS = {
  /** Operations that may wait for the worker at once. */
  maxWaiting: 32,
  /** Room kept beyond that for operations that end or remove something. */
  reserve: 8,
} as const;

export interface ChatStoreOptions {
  /** The storage folder of the extension, as the extension host gives it. */
  readonly root: string;
  readonly platform?: string;
  /** The file of the worker. By default the one beside this file. */
  readonly workerFile?: URL | string;
  /** Starts a worker. Replaced in tests. */
  readonly start?: (data: WorkerStart) => WorkerLike;
}

interface Waiting {
  readonly resolve: (outcome: ChatOutcome<unknown>) => void;
}

/** A worker that is open, or is being opened. */
interface Running {
  readonly worker: WorkerLike;
  readonly opened: Promise<string>;
  readonly exited: Promise<void>;
  readonly waiting: Map<number, Waiting>;
}

export class ChatStore {
  readonly #start: () => WorkerLike;
  #running: Running | undefined;
  /** The worker that stopped, until it has exited. */
  #stopping: Promise<void> = Promise.resolve();
  #next = 0;
  #closed = false;
  /** Operations taken and not answered yet. */
  #taken = 0;
  /** Operations taken and not sent yet. */
  readonly #unposted = new Set<Promise<void>>();
  /** Made once when the database was made. */
  readonly databaseId: string;

  private constructor(start: () => WorkerLike, running: Running, databaseId: string) {
    this.#start = start;
    this.#running = running;
    this.databaseId = databaseId;
  }

  /**
   * Starts the worker and opens the database in it.
   *
   * @throws StorageRefused with the reason, which names no path.
   */
  static async open(options: ChatStoreOptions): Promise<ChatStore> {
    const data: WorkerStart = {
      root: options.root,
      platform: options.platform ?? process.platform,
    };
    const file = options.workerFile ?? new URL('./chatWorker.js', import.meta.url);
    const start = (): WorkerLike =>
      options.start?.(data) ?? new Worker(file, { workerData: data, stdout: true, stderr: true });
    const running = ChatStore.#run(start);
    let databaseId: string;
    try {
      databaseId = await running.opened;
    } catch (error) {
      await running.worker.terminate();
      throw error;
    }
    const store = new ChatStore(start, running, databaseId);
    store.#watch(running);
    return store;
  }

  static #run(start: () => WorkerLike): Running {
    const worker = start();
    const waiting = new Map<number, Waiting>();
    let opened!: (id: string) => void;
    let refused!: (error: unknown) => void;
    let exited!: () => void;
    const running: Running = {
      worker,
      waiting,
      opened: new Promise<string>((resolve, reject) => {
        opened = resolve;
        refused = reject;
      }),
      exited: new Promise<void>((resolve) => {
        exited = resolve;
      }),
    };
    // Not left unhandled when no one waits for the opening any more.
    running.opened.catch(() => undefined);
    worker.on('message', (message) => {
      if ('open' in message) {
        opened(message.open);
      } else if ('refused' in message) {
        refused(new StorageRefused(message.refused));
      } else {
        const one = waiting.get(message.id);
        waiting.delete(message.id);
        one?.resolve(
          message.outcome === 'done'
            ? { outcome: 'done', value: message.value }
            : { outcome: message.outcome },
        );
      }
    });
    worker.on('error', () => {
      // Told by the exit that follows.
    });
    worker.on('exit', () => {
      refused(new StorageRefused('store-damaged'));
      for (const one of waiting.values()) {
        one.resolve({ outcome: 'unknown' });
      }
      waiting.clear();
      exited();
    });
    return running;
  }

  /** How many operations were taken and are not answered yet. */
  get waiting(): number {
    return this.#taken;
  }

  /** The size of the database with its log. */
  size(): Promise<ChatOutcome<ChatOps['size']>> {
    return this.#ask('size', false);
  }

  /**
   * Copies what the log holds into the database, as far as no reader is in
   * the way. It may use the room kept in reserve: it is what keeps the log
   * from growing, which load must not stop.
   */
  checkpoint(): Promise<ChatOutcome<ChatOps['checkpoint']>> {
    return this.#ask('checkpoint', true);
  }

  /**
   * Sends an operation to the worker, when there is room for it. The room
   * is taken at once, before anything is awaited, so that calls made
   * together are counted together.
   *
   * @param reserved Whether it may use the room kept for operations that
   *   end or remove something.
   */
  async #ask<K extends ChatOp>(op: K, reserved: boolean): Promise<ChatOutcome<ChatOps[K]>> {
    if (this.#closed) {
      return { outcome: 'closed' };
    }
    const room = CHAT_STORE_LIMITS.maxWaiting + (reserved ? CHAT_STORE_LIMITS.reserve : 0);
    if (this.#taken >= room) {
      return { outcome: 'busy' };
    }
    this.#taken += 1;
    let sent!: () => void;
    // Closing waits for this, so that the worker gets it before it is told to close.
    const posted = new Promise<void>((resolve) => {
      sent = resolve;
    });
    this.#unposted.add(posted);
    try {
      let running = this.#running;
      if (running === undefined) {
        // The worker stopped: a new one, once the old one has exited.
        await this.#stopping;
        running = this.#running ?? this.#restart();
      }
      try {
        await running.opened;
      } catch {
        return { outcome: 'failed' };
      }
      if (this.#running !== running) {
        // It stopped before this was sent: nothing was done.
        return { outcome: 'failed' };
      }
      const id = this.#next;
      this.#next += 1;
      const answer = new Promise<ChatOutcome<unknown>>((resolve) => {
        running.waiting.set(id, { resolve });
      });
      running.worker.postMessage({ id, op });
      sent();
      return (await answer) as ChatOutcome<ChatOps[K]>;
    } finally {
      sent();
      this.#unposted.delete(posted);
      this.#taken -= 1;
    }
  }

  #restart(): Running {
    const running = ChatStore.#run(this.#start);
    this.#watch(running);
    this.#running = running;
    return running;
  }

  /** Lets go of a worker when it stops. */
  #watch(running: Running): void {
    this.#stopping = running.exited.then(() => {
      if (this.#running === running) {
        this.#running = undefined;
      }
    });
  }

  /**
   * Ends the worker in order: what it was given is answered, its log is
   * copied into the database, and the database is closed.
   */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    // What was taken before is sent first.
    await Promise.all(this.#unposted);
    const running = this.#running;
    if (running === undefined) {
      // One that stopped on its own: it is let go of once it has exited.
      await this.#stopping;
      return;
    }
    running.worker.postMessage({ close: true });
    await running.exited;
  }
}
