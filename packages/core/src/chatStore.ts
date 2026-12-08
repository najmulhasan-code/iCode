import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import {
  type JournalLine,
  type JournalRecord,
  type JournalState,
  MAX_LINE_BYTES,
  advance,
  encodeLine,
  jsonSnapshot,
  readJournal,
} from './journal.js';
import { type SessionReading, readSession } from './sessionRecords.js';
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

/**
 * Which state of a chat something speaks of. An operation that changes a
 * chat requires the state it was decided on, and gives the new one.
 */
export interface ChatIdentity {
  readonly chat: string;
  /** The epoch the chat belongs to. A removal of all raises the epoch of the database. */
  readonly epoch: number;
  /** Raised by every change. */
  readonly revision: number;
  /** How many records the chat has, its header included. */
  readonly count: number;
  /** The check value of the last record. */
  readonly head: string;
}

/** The operations the worker knows: what each is given, and what it gives back. */
export interface ChatOps {
  /** The size of the database with its log, in bytes. */
  size: { args: null; value: { bytes: number } };
  /** Copies what the log holds into the database, as far as no reader is in the way. */
  checkpoint: { args: null; value: { done: boolean } };
  /** Makes a chat with its header. */
  createChat: {
    args: { readonly chat: string; readonly workspace: string; readonly at: number };
    value: ChatIdentity;
  };
  /** Adds one record that the engine has checked, when the chat is still as it was. */
  appendLine: {
    args: { readonly identity: ChatIdentity; readonly line: JournalLine };
    value: ChatIdentity;
  };
  /** Records of a chat from a number on, as stored, with the state they belong to. */
  readPage: {
    args: { readonly chat: string; readonly from: number };
    value: { readonly identity: ChatIdentity; readonly lines: readonly Uint8Array[] };
  };
}
export type ChatOp = keyof ChatOps;

/** Ways an operation is answered without its value. Nothing was done in any of them but `unknown`. */
export type ChatRefusal =
  /** The chat is not as the operation required: another change came first. */
  | 'conflict'
  /** The chat was deleted, or all chats were removed. */
  | 'deleted'
  /** There is no such chat. */
  | 'missing'
  /** A record, or a chat to be read whole, is larger than is allowed. */
  | 'too-large'
  /** The database has reached its largest size. */
  | 'full'
  /** What is stored does not read as it must. */
  | 'damaged'
  /** A record that is not one the chat may have next. */
  | 'invalid';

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
  | { readonly outcome: 'closed' }
  | { readonly outcome: ChatRefusal };

/** What the worker is given when it starts. */
export interface WorkerStart {
  readonly root: string;
  readonly platform: string;
  /** The largest the database with its log may grow before new chats and records are refused. */
  readonly maxDbBytes: number;
}
/** A request to the worker. */
export type WorkerRequest =
  { readonly id: number; readonly op: ChatOp; readonly args: unknown } | { readonly close: true };
/** What the worker posts. */
export type WorkerMessage =
  | { readonly open: string }
  | { readonly refused: StorageRefusal }
  | { readonly id: number; readonly outcome: 'done'; readonly value: unknown }
  | { readonly id: number; readonly outcome: 'busy' | 'failed' | ChatRefusal };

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
  /** Bytes of records that may wait for the worker at once. */
  maxWaitingBytes: 64 * 1024 * 1024,
  /** A page of records read at once holds at most this many bytes, or one record. */
  pageBytes: 8 * 1024 * 1024,
  /** A chat larger than this is not read whole. Provisional. */
  maxChatBytes: 64 * 1024 * 1024,
  /** The largest the database with its log may grow. Provisional. */
  maxDbBytes: 4 * 1024 * 1024 * 1024,
  /** How often a read whose chat changed meanwhile is begun again. */
  readTries: 3,
} as const;

/** A chat as read and checked, record by record, with the state it is at. */
export interface CheckedChat {
  readonly identity: ChatIdentity;
  readonly records: readonly JournalRecord[];
  /** The order state after the last record. */
  readonly state: JournalState;
  readonly reading: SessionReading;
}

export interface ChatStoreOptions {
  /** The storage folder of the extension, as the extension host gives it. */
  readonly root: string;
  readonly platform?: string;
  /** The file of the worker. By default the one beside this file. */
  readonly workerFile?: URL | string;
  /** Starts a worker. Replaced in tests. */
  readonly start?: (data: WorkerStart) => WorkerLike;
  /** The largest the database may grow. Smaller in tests. */
  readonly maxDbBytes?: number;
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
  /** Bytes of the records among them. */
  #takenBytes = 0;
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
      maxDbBytes: options.maxDbBytes ?? CHAT_STORE_LIMITS.maxDbBytes,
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
  size(): Promise<ChatOutcome<ChatOps['size']['value']>> {
    return this.#ask('size', null);
  }

  /**
   * Copies what the log holds into the database, as far as no reader is in
   * the way. It may use the room kept in reserve: it is what keeps the log
   * from growing, which load must not stop.
   */
  checkpoint(): Promise<ChatOutcome<ChatOps['checkpoint']['value']>> {
    return this.#ask('checkpoint', null, { reserved: true });
  }

  /**
   * Makes a chat of a workspace, with a header of its own.
   *
   * @param workspace The workspace, as the extension names it: 64 hexadecimal digits.
   */
  async createChat(workspace: string, at: number = Date.now()): Promise<ChatOutcome<CheckedChat>> {
    const chat = randomBytes(16).toString('hex');
    const made = await this.#ask('createChat', { chat, workspace, at });
    if (made.outcome !== 'done') {
      return made;
    }
    // The header is checked as every record is, from what was stored.
    return this.readChat(chat);
  }

  /**
   * Adds a record to a chat as it was read. The record is checked first:
   * it must be one the chat may have next. It is stored only when the
   * chat is still in that state.
   */
  async append(chat: CheckedChat, line: JournalLine): Promise<ChatOutcome<CheckedChat>> {
    const [kind, given] = line;
    const kept = jsonSnapshot(given);
    if (kept === undefined) {
      return { outcome: 'invalid' };
    }
    const body = kept.value as Readonly<Record<string, unknown>>;
    const record: JournalRecord = { seq: chat.identity.count, t: kind, body };
    const after = advance(chat.state, record);
    if (typeof after === 'string') {
      return { outcome: 'invalid' };
    }
    const records = [...chat.records, record];
    const reading = readSession(records);
    if (typeof reading === 'string' || reading.damage !== undefined) {
      return { outcome: 'invalid' };
    }
    const { bytes, sum } = encodeLine(record, chat.state.sum);
    if (bytes.length > MAX_LINE_BYTES) {
      return { outcome: 'too-large' };
    }
    const stored = await this.#ask(
      'appendLine',
      { identity: chat.identity, line: [kind, body] },
      { bytes: bytes.length },
    );
    if (stored.outcome !== 'done') {
      return stored;
    }
    if (stored.value.head !== sum) {
      // The worker wrote other bytes than were checked here.
      return { outcome: 'damaged' };
    }
    return {
      outcome: 'done',
      value: { identity: stored.value, records, state: { ...after, sum }, reading },
    };
  }

  /**
   * Reads a chat whole and checks it: the chain of check values from its
   * header on, the order of its records, and what each holds. A chat that
   * changed while it was read in pages is read again, a bounded number of
   * times, and is then busy.
   */
  async readChat(chat: string): Promise<ChatOutcome<CheckedChat>> {
    for (let tries = 0; tries < CHAT_STORE_LIMITS.readTries; tries += 1) {
      const read = await this.#readOnce(chat);
      if (read !== 'changed') {
        return read;
      }
    }
    return { outcome: 'busy' };
  }

  async #readOnce(chat: string): Promise<ChatOutcome<CheckedChat> | 'changed'> {
    const lines: Uint8Array[] = [];
    let bytes = 0;
    let identity: ChatIdentity | undefined;
    for (;;) {
      const page = await this.#ask('readPage', { chat, from: lines.length });
      if (page.outcome !== 'done') {
        return page;
      }
      const seen = page.value.identity;
      if (identity === undefined) {
        identity = seen;
      } else if (
        seen.epoch !== identity.epoch ||
        seen.revision !== identity.revision ||
        seen.count !== identity.count ||
        seen.head !== identity.head
      ) {
        return 'changed';
      }
      for (const line of page.value.lines) {
        bytes += line.length;
        lines.push(line);
      }
      if (bytes > CHAT_STORE_LIMITS.maxChatBytes) {
        return { outcome: 'too-large' };
      }
      if (lines.length >= identity.count || page.value.lines.length === 0) {
        break;
      }
    }
    // Each page is read at one moment with the state of that moment, and
    // the state did not move between pages: records that do not match it
    // are damage, not a change.
    if (lines.length !== identity.count) {
      return { outcome: 'damaged' };
    }
    const all = new Uint8Array(bytes);
    let at = 0;
    for (const line of lines) {
      all.set(line, at);
      at += line.length;
    }
    const journal = readJournal(all);
    const header = journal.records[0]?.body;
    if (
      journal.end !== 'clean' ||
      journal.records.length !== identity.count ||
      journal.state.sum !== identity.head ||
      header?.chat !== chat ||
      header.file !== chat ||
      header.database !== this.databaseId
    ) {
      return { outcome: 'damaged' };
    }
    const reading = readSession(journal.records);
    if (typeof reading === 'string' || reading.damage !== undefined) {
      return { outcome: 'damaged' };
    }
    return {
      outcome: 'done',
      value: { identity, records: journal.records, state: journal.state, reading },
    };
  }

  /**
   * Sends an operation to the worker, when there is room for it. The room
   * is taken at once, before anything is awaited, so that calls made
   * together are counted together.
   *
   * @param reserved Whether it may use the room kept for operations that
   *   end or remove something.
   */
  async #ask<K extends ChatOp>(
    op: K,
    args: ChatOps[K]['args'],
    { reserved = false, bytes = 0 }: { reserved?: boolean; bytes?: number } = {},
  ): Promise<ChatOutcome<ChatOps[K]['value']>> {
    if (this.#closed) {
      return { outcome: 'closed' };
    }
    const room = CHAT_STORE_LIMITS.maxWaiting + (reserved ? CHAT_STORE_LIMITS.reserve : 0);
    if (
      this.#taken >= room ||
      (this.#takenBytes > 0 && this.#takenBytes + bytes > CHAT_STORE_LIMITS.maxWaitingBytes)
    ) {
      return { outcome: 'busy' };
    }
    this.#taken += 1;
    this.#takenBytes += bytes;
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
      running.worker.postMessage({ id, op, args });
      sent();
      return (await answer) as ChatOutcome<ChatOps[K]['value']>;
    } finally {
      sent();
      this.#unposted.delete(posted);
      this.#taken -= 1;
      this.#takenBytes -= bytes;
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
