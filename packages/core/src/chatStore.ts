import { createHash, randomBytes } from 'node:crypto';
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
  /**
   * Writes records of a turn that the engine has checked, in one
   * transaction, when the chat is still in the state it was read at and
   * the turn's token is as the kind requires. Kept with a receipt.
   */
  writeTurn: { args: TurnWrite; value: TurnWritten };
  /** A page of the chats of a workspace, the latest first. */
  listPage: {
    args: {
      readonly workspace: string;
      readonly after: ListCursor | null;
      readonly limit: number;
    };
    value: { readonly entries: readonly ListedChat[]; readonly next: ListCursor | null };
  };
  /** Deletes a chat that is still in the state it was read at. Kept with a receipt. */
  deleteChat: {
    args: { readonly op: string; readonly identity: ChatIdentity };
    value: { readonly deleted: string };
  };
  /**
   * Makes a chat that holds another's records up to a boundary, under a
   * header of its own and a chain of check values made anew, when the
   * source is still in the state it was read at. Kept with a receipt.
   */
  branchChat: {
    args: {
      readonly op: string;
      readonly source: ChatIdentity;
      readonly chat: string;
      readonly at: number;
      readonly lines: readonly JournalLine[];
    };
    value: ChatIdentity;
  };
  /** Removes every chat at once, by raising the epoch of the database. Kept with a receipt. */
  removeAll: { args: { readonly op: string }; value: { readonly epoch: number } };
  /** Whether a turn's token still holds: the turn is open, and is this engine's. */
  presence: {
    args: { readonly chat: string; readonly token: string };
    value: { readonly held: boolean };
  };
  /**
   * One short step of cleanup: removes at most a batch of what is no longer
   * needed, and says whether more is left.
   */
  tidy: {
    args: { readonly now: number; readonly batch: number };
    value: { readonly removed: number; readonly more: boolean };
  };
  /** SQLite's own quick check of the whole database. */
  quickCheck: { args: null; value: { readonly ok: boolean } };
  /** What became of an operation, by its receipt. */
  outcomeOf: {
    args: { readonly op: string; readonly sentAt: number };
    value: {
      readonly found: boolean;
      readonly value?: unknown;
      /** Not found, and sent early enough that cleanup may have removed its receipt. */
      readonly forgotten?: boolean;
    };
  };
  /** Records of a chat from a number on, as stored, with the state they belong to. */
  readPage: {
    args: { readonly chat: string; readonly from: number };
    value: {
      readonly identity: ChatIdentity;
      /** What a reader may know of the open turn: a hash of its token, or nothing. */
      readonly seen: string | null;
      readonly lines: readonly Uint8Array[];
    };
  };
}
export type ChatOp = keyof ChatOps;

/**
 * One chat in a list. Drawn from what the database keeps beside the
 * records, which is not checked against them: it is for showing a list,
 * and never decides anything. A chat is checked when it is opened.
 */
export interface ListedChat {
  readonly chat: string;
  /** The chat's state as the list saw it: enough to delete it without reading it. */
  readonly identity: ChatIdentity;
  /** The beginning of the first thing the person wrote, unchecked. */
  readonly first: string | null;
  /** How many turns have ended, unchecked. */
  readonly turns: number;
  readonly createdAt: number;
  /** The time of the last record that gave one, unchecked. */
  readonly lastAt: number;
  /** A turn had not ended when the chat was last written: an engine may still be writing it. */
  readonly open: boolean;
}

/** Where a list goes on: after this chat, in the order of the list. */
export interface ListCursor {
  readonly lastAt: number;
  readonly chat: string;
}

/**
 * - `reserve`: starts a turn; no turn may be open. A new token is made.
 * - `note`: adds records to the open turn, its steps and notes; the token
 *   must be the turn's.
 * - `finish`: ends the open turn; the token must be the turn's. It is cleared.
 * - `takeOver`: ends the open turn as interrupted and starts a new one;
 *   the token must be the one that was seen. A new token is made.
 * - `between`: adds records while no turn is open, such as a note to tell
 *   with the next message; no token is given or made.
 */
export type TurnKind = 'reserve' | 'note' | 'finish' | 'takeOver' | 'between';

export interface TurnWrite {
  readonly kind: TurnKind;
  /** The operation's own name, made by the engine: a repeat is answered from its receipt. */
  readonly op: string;
  readonly identity: ChatIdentity;
  /** The token of the open turn, held by this engine: for a note and an end. */
  readonly token: string | null;
  /** The open turn as a read saw it, as a hash of its token: for a takeover. */
  readonly seen: string | null;
  readonly lines: readonly JournalLine[];
}

/** What a reader is told of a turn's token: enough to name the turn, not to write it. */
export function seenOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface TurnWritten {
  readonly identity: ChatIdentity;
  /** The token of the turn that is open now, or nothing. */
  readonly token: string | null;
}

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
  | { readonly id: number; readonly op: ChatOp; readonly args: unknown }
  | { readonly close: true; readonly checkpoint: boolean };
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
  /**
   * Room kept at the end of a chat for ending its turn and saying that
   * saving stopped: no other write takes a chat into it.
   */
  finishBytes: 1024 * 1024,
  /** The largest the database with its log may grow. Provisional. */
  maxDbBytes: 4 * 1024 * 1024 * 1024,
  /** How often a read whose chat changed meanwhile is begun again. */
  readTries: 3,
  /** The most chats one page of a list holds. */
  listPage: 100,
  /** The most bytes of records a branch copies. Provisional. */
  maxBranchBytes: 64 * 1024 * 1024,
  /** How many rows one step of cleanup removes at most. */
  tidyBatch: 500,
  /**
   * How many bytes of records one step of cleanup removes at most, past the
   * first. Small, so that a save waits for a step well within its busy wait.
   */
  tidyBytes: 1024 * 1024,
  /**
   * How long a receipt is kept. An operation older than this is answered
   * unknown, never "not done". Provisional.
   */
  receiptMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/** A chat as read and checked, record by record, with the state it is at. */
export interface CheckedChat {
  readonly identity: ChatIdentity;
  /**
   * The token of the turn that was open when it was read, or nothing. The
   * engine that holds it may write that turn; another may take it over by
   * naming it.
   */
  readonly token: string | null;
  /** The open turn as this read saw it, as a hash of its token, or nothing. */
  readonly seen: string | null;
  readonly records: readonly JournalRecord[];
  /** The order state after the last record. */
  readonly state: JournalState;
  readonly reading: SessionReading;
  /** How many bytes its records take, as stored. */
  readonly bytes: number;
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
  /** The largest a chat may grow, and the room kept at its end. Smaller in tests. */
  readonly maxChatBytes?: number;
  readonly finishBytes?: number;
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
  readonly #maxChatBytes: number;
  readonly #finishBytes: number;

  private constructor(
    start: () => WorkerLike,
    running: Running,
    databaseId: string,
    options: ChatStoreOptions,
  ) {
    this.#start = start;
    this.#running = running;
    this.databaseId = databaseId;
    this.#maxChatBytes = options.maxChatBytes ?? CHAT_STORE_LIMITS.maxChatBytes;
    this.#finishBytes = options.finishBytes ?? CHAT_STORE_LIMITS.finishBytes;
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
    const store = new ChatStore(start, running, databaseId, options);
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
   * A page of the chats of a workspace that are not deleted, the latest
   * first. Give the `next` of a page to get the page after it.
   *
   * @param workspace The workspace, as the extension names it.
   */
  listChats(
    workspace: string,
    after: ListCursor | null = null,
    limit: number = CHAT_STORE_LIMITS.listPage,
  ): Promise<ChatOutcome<ChatOps['listPage']['value']>> {
    const size = Number.isFinite(limit)
      ? Math.min(Math.max(1, Math.floor(limit)), CHAT_STORE_LIMITS.listPage)
      : CHAT_STORE_LIMITS.listPage;
    return this.#ask('listPage', { workspace, after, limit: size });
  }

  /** A new name for an operation, to give it again when its outcome is asked for or it is repeated. */
  static newOperation(): string {
    return randomBytes(16).toString('hex');
  }

  /**
   * Starts a turn: stores its first record and gives the turn's token.
   * Only once this is done may the provider be asked. Refused as a
   * conflict when the chat moved since it was read, or a turn is open.
   */
  reserveTurn(
    chat: CheckedChat,
    start: Readonly<Record<string, unknown>>,
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    return this.#write('reserve', chat, [['turn-start', start]], op, false);
  }

  /** Adds a note to the turn this engine holds. */
  appendNote(
    chat: CheckedChat,
    note: Readonly<Record<string, unknown>>,
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    return this.#write('note', chat, [['note', note]], op, false);
  }

  /**
   * Adds a step to the turn this engine holds, with the notes it set, in
   * one transaction: a step is never stored without what it noted.
   */
  appendStep(
    chat: CheckedChat,
    step: Readonly<Record<string, unknown>>,
    notes: readonly Readonly<Record<string, unknown>>[] = [],
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    const lines: JournalLine[] = [
      ['step', step],
      ...notes.map((note): JournalLine => ['note', note]),
    ];
    return this.#write('note', chat, lines, op, false);
  }

  /** Notes in the turn this engine holds that the conversation was made shorter for the model. */
  appendShortening(
    chat: CheckedChat,
    shortened: Readonly<Record<string, unknown>>,
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    return this.#write('note', chat, [['shortened', shortened]], op, false);
  }

  /**
   * Ends the turn this engine holds. The turn is saved when this is done.
   * It may use the room kept in reserve: load never stops a turn ending.
   *
   * @param stopped Given when saving stops for good with this turn: the
   *   line that says why, stored after the end in the same transaction.
   */
  finishTurn(
    chat: CheckedChat,
    end: Readonly<Record<string, unknown>>,
    op: string = ChatStore.newOperation(),
    stopped?: Readonly<Record<string, unknown>>,
  ): Promise<ChatOutcome<CheckedChat>> {
    const lines: JournalLine[] = [['turn-end', end]];
    if (stopped !== undefined) {
      lines.push(['stopped', stopped]);
    }
    return this.#write('finish', chat, lines, op, true);
  }

  /**
   * Adds records while no turn is open: a note to tell with the next
   * message, or the line that says saving stopped. Refused as a conflict
   * when the chat moved since it was read, or a turn is open.
   */
  writeBetween(
    chat: CheckedChat,
    lines: readonly JournalLine[],
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    return this.#write('between', chat, lines, op, false);
  }

  /**
   * Ends a turn that another engine holds, or held, as interrupted, and
   * starts a new one, when the turn is still the one that was seen.
   */
  takeOver(
    chat: CheckedChat,
    end: Readonly<Record<string, unknown>>,
    start: Readonly<Record<string, unknown>>,
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    return this.#write(
      'takeOver',
      chat,
      [
        ['turn-end', end],
        ['turn-start', start],
      ],
      op,
      false,
    );
  }

  /**
   * Deletes a chat. From the moment this is done the chat is in no list,
   * takes no write and is read as deleted. It requires the chat as it was
   * read or listed: a chat that moved meanwhile gives a conflict. A chat
   * that cannot be read, being damaged or too large, can be deleted by
   * the state its list entry gives.
   * It may use the room kept in reserve, and is not refused when the
   * database is full.
   */
  deleteChat(
    chat: ChatIdentity,
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<ChatOps['deleteChat']['value']>> {
    return this.#ask('deleteChat', { op, identity: chat }, { reserved: true });
  }

  /**
   * Makes a new chat from another one up to the end of a turn: what was
   * said up to there, to go on from there in another way. The source must
   * still be as it was read; the new chat stays when the source is deleted.
   *
   * @param upTo How many records of the source to take, its header
   *   included. The last of them must end a turn.
   */
  async branchChat(
    source: CheckedChat,
    upTo: number,
    at: number = Date.now(),
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<CheckedChat>> {
    if (
      !Number.isSafeInteger(upTo) ||
      upTo < 2 ||
      upTo > source.records.length ||
      source.records[upTo - 1]?.t !== 'turn-end'
    ) {
      return { outcome: 'invalid' };
    }
    const lines: JournalLine[] = source.records.slice(1, upTo).map(({ t, body }) => [t, body]);
    let bytes = 0;
    for (const [t, body] of lines) {
      bytes += encodeLine({ seq: 0, t, body }, '').bytes.length;
    }
    if (bytes > CHAT_STORE_LIMITS.maxBranchBytes) {
      return { outcome: 'too-large' };
    }
    // Named by the operation, so that a repeat names the same copy.
    const chat = op;
    const made = await this.#ask(
      'branchChat',
      { op, source: source.identity, chat, at, lines },
      { bytes },
    );
    if (made.outcome !== 'done') {
      return made;
    }
    // Checked as every chat is, from what was stored, and it must hold
    // exactly the source's records up to the boundary.
    const copy = await this.readChat(made.value.chat);
    if (
      copy.outcome === 'done' &&
      JSON.stringify(copy.value.records.slice(1)) !== JSON.stringify(source.records.slice(1, upTo))
    ) {
      return { outcome: 'damaged' };
    }
    return copy;
  }

  /**
   * Removes every chat at once. The chats of earlier epochs are in no list
   * and take no write from the moment this is done, however many there
   * are; their records go later. It may use the room kept in reserve.
   */
  removeAll(
    op: string = ChatStore.newOperation(),
  ): Promise<ChatOutcome<ChatOps['removeAll']['value']>> {
    return this.#ask('removeAll', { op }, { reserved: true });
  }

  /**
   * Whether the turn this engine holds is still its own. Asked before a
   * tool runs: a turn that was taken over or deleted must not act.
   */
  async presence(chat: CheckedChat): Promise<ChatOutcome<ChatOps['presence']['value']>> {
    if (chat.token === null) {
      return { outcome: 'done', value: { held: false } };
    }
    return this.#ask('presence', { chat: chat.identity.chat, token: chat.token });
  }

  /**
   * One short step of cleanup: the records of deleted chats and of chats
   * removed with all others, the rows of the latter once they are empty,
   * and receipts older than they are kept. Each step is one short
   * transaction, so a save waits at most for one step. Meant for a store
   * of its own, opened for cleanup, so that it never queues before a save.
   */
  tidy(now: number = Date.now()): Promise<ChatOutcome<ChatOps['tidy']['value']>> {
    return this.#ask('tidy', { now, batch: CHAT_STORE_LIMITS.tidyBatch });
  }

  /**
   * Cleans up step by step until nothing is left, or until asked to stop
   * between steps, as when the engine has a request to serve.
   *
   * @returns How many rows were removed.
   */
  async tidyAll(stop: () => boolean = () => false, now: number = Date.now()): Promise<number> {
    let removed = 0;
    while (!stop()) {
      const step = await this.tidy(now);
      if (step.outcome !== 'done') {
        break;
      }
      removed += step.value.removed;
      if (!step.value.more) {
        break;
      }
    }
    return removed;
  }

  /** SQLite's own quick check of the whole database. Slow on a large one: run it rarely. */
  quickCheck(): Promise<ChatOutcome<ChatOps['quickCheck']['value']>> {
    return this.#ask('quickCheck', null);
  }

  /**
   * What became of an operation, by its receipt. Not found means it did
   * not commit only once the worker it was sent to has exited. An
   * operation sent so long ago that its receipt may have been cleaned up
   * is answered unknown.
   *
   * @param sentAt When the operation was first sent, by this engine's clock.
   */
  async outcomeOf(op: string, sentAt: number): Promise<ChatOutcome<ChatOps['outcomeOf']['value']>> {
    const known = await this.#ask('outcomeOf', { op, sentAt });
    return known.outcome === 'done' && known.value.forgotten === true
      ? { outcome: 'unknown' }
      : known;
  }

  /**
   * Checks records against the chat as it was read, then has them stored.
   * A record the chat may not have next is refused here, and nothing is sent.
   */
  async #write(
    kind: TurnKind,
    chat: CheckedChat,
    given: readonly JournalLine[],
    op: string,
    reserved: boolean,
  ): Promise<ChatOutcome<CheckedChat>> {
    // A turn is written only by the engine that holds its token, started
    // only when none is open, and taken over only as a read saw it.
    if (
      ((kind === 'reserve' || kind === 'between') && chat.seen !== null) ||
      ((kind === 'note' || kind === 'finish') && chat.token === null) ||
      (kind === 'takeOver' && chat.seen === null)
    ) {
      return { outcome: 'conflict' };
    }
    // Between turns no turn is begun or ended: that would leave one open
    // without a token, or end one that no engine holds.
    if (kind === 'between' && given.some(([t]) => t === 'turn-start' || t === 'turn-end')) {
      return { outcome: 'invalid' };
    }
    // A write without a line would change nothing but the chat's revision.
    if (given.length === 0) {
      return { outcome: 'invalid' };
    }
    const records = [...chat.records];
    const lines: JournalLine[] = [];
    let state = chat.state;
    let bytes = 0;
    for (const [t, body] of given) {
      const kept = jsonSnapshot(body);
      if (kept === undefined) {
        return { outcome: 'invalid' };
      }
      const record: JournalRecord = {
        seq: records.length,
        t,
        body: kept.value as Readonly<Record<string, unknown>>,
      };
      const after = advance(state, record);
      if (typeof after === 'string') {
        return { outcome: 'invalid' };
      }
      const encoded = encodeLine(record, state.sum);
      if (encoded.bytes.length > MAX_LINE_BYTES) {
        return { outcome: 'too-large' };
      }
      bytes += encoded.bytes.length;
      state = { ...after, sum: encoded.sum };
      records.push(record);
      lines.push([t, record.body]);
    }
    // A chat that grew past what may be read could never be opened again,
    // nor its turn ended. Only the end of a turn, and the line that says
    // saving stopped, may take it into the room kept at its end.
    const ending = kind === 'finish' || given.every(([t]) => t === 'stopped');
    const most = ending ? this.#maxChatBytes : this.#maxChatBytes - this.#finishBytes;
    if (chat.bytes + bytes > most) {
      return { outcome: 'too-large' };
    }
    const reading = readSession(records);
    if (typeof reading === 'string' || reading.damage !== undefined) {
      return { outcome: 'invalid' };
    }
    const stored = await this.#ask(
      'writeTurn',
      { kind, op, identity: chat.identity, token: chat.token, seen: chat.seen, lines },
      { bytes, reserved: reserved || ending },
    );
    if (stored.outcome !== 'done') {
      return stored;
    }
    if (stored.value.identity.head !== state.sum) {
      // The worker wrote other bytes than were checked here.
      return { outcome: 'damaged' };
    }
    return {
      outcome: 'done',
      value: {
        identity: stored.value.identity,
        token: stored.value.token,
        seen: stored.value.token === null ? null : seenOf(stored.value.token),
        records,
        state,
        reading,
        bytes: chat.bytes + bytes,
      },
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
    let openTurn: string | null = null;
    for (;;) {
      const page = await this.#ask('readPage', { chat, from: lines.length });
      if (page.outcome !== 'done') {
        return page;
      }
      const seen = page.value.identity;
      if (identity === undefined) {
        identity = seen;
        openTurn = page.value.seen;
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
      if (bytes > this.#maxChatBytes) {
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
      value: {
        identity,
        token: null,
        seen: openTurn,
        records: journal.records,
        state: journal.state,
        reading,
        bytes,
      },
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
   * copied into the database, unless `checkpoint` is false, and the
   * database is closed.
   */
  async close(options: { readonly checkpoint?: boolean } = {}): Promise<void> {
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
    running.worker.postMessage({ close: true, checkpoint: options.checkpoint ?? true });
    await running.exited;
  }
}
