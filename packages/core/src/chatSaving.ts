/**
 * Saves one conversation into the store of saved chats as it goes: each
 * turn when it starts, each message of the turn as it is added, the end of
 * the turn, and the notes told between turns.
 *
 * Writes go one at a time, in order, each from the state the one before
 * gave. A write that is not stored stops saving for good: the chat then
 * says why with a last line, written with the end of the turn or between
 * turns, and the conversation goes on in memory only. A chat that another
 * window took over is left to it: nothing more is written here.
 */

import { type ChatOutcome, ChatStore, type CheckedChat } from './chatStore.js';
import type { ChatMessage } from './model.js';
import {
  type SavingStopped,
  type Step,
  type TurnEnd,
  type TurnStart,
  pendingBody,
  shortenedBody,
  stepBody,
  turnEndBody,
  turnStartBody,
} from './sessionRecords.js';

/** What the saver needs of the store. Replaced in tests. */
export type SavingStore = Pick<
  ChatStore,
  | 'createChat'
  | 'reserveTurn'
  | 'takeOver'
  | 'appendStep'
  | 'appendShortening'
  | 'finishTurn'
  | 'writeBetween'
  | 'presence'
>;

/**
 * - `saving`: every write so far was stored.
 * - `stopped`: a write was not stored, and nothing more is saved.
 * - `taken`: another window took the chat over, and writes it from now on.
 */
export type SavingState = 'saving' | 'stopped' | 'taken';

/** What a tool that changes something is told when the chat is no longer this window's. */
export const TAKEN_OVER = 'the chat was taken over in another window';

/** The end of a turn as the engine knows it: the saver adds its number and time. */
export type EndOfTurn = TurnEnd extends infer End
  ? End extends TurnEnd
    ? Omit<End, 'turn' | 'at'>
    : never
  : never;

/** A turn start as the engine knows it: the saver adds its number and time. */
export type StartOfTurn = Omit<TurnStart, 'turn' | 'at'>;

/** A step as the engine knows it: the saver adds the turn, its place and the time. */
export type StepOfTurn = Omit<Step, 'turn' | 'index' | 'at' | 'message'>;

export interface ChatSaverOptions {
  readonly store: SavingStore;
  /** The workspace, as the extension names it. */
  readonly workspace: string;
  /** Told once when another window takes the chat over, so that the turn can be stopped. */
  readonly onTaken?: () => void;
  /**
   * A saved chat to go on saving into, as it was read and checked. Without
   * it a chat is made with the first turn.
   */
  readonly from?: CheckedChat;
  readonly now?: () => number;
}

/** How long a write waits before it asks a busy store again. */
const BUSY_WAIT_MS = 250;

/** The refusal of a write, as the reason the chat gives for no longer being saved. */
function reasonOf(outcome: string): SavingStopped {
  return outcome === 'too-large' ? 'too-large' : outcome === 'full' ? 'full' : 'failed';
}

export class ChatSaver {
  readonly #store: SavingStore;
  readonly #workspace: string;
  readonly #onTaken: (() => void) | undefined;
  readonly #now: () => number;
  #chat: CheckedChat | undefined;
  #state: SavingState = 'saving';
  #why: SavingStopped | undefined;
  /** How many turns were started in the chat. */
  #turns = 0;
  /** The open turn: its number, how many steps it wrote, and why saving stopped in it. */
  #open: { turn: number; steps: number; stopped?: SavingStopped } | undefined;
  /** What the adapters remembered, as the chat holds it. */
  #remembered = new Map<string, string>();
  /** Notes to tell that came while no write between turns could be made. */
  #waiting: string[] = [];
  /**
   * Set when a write's outcome stayed unknown: it may have been stored,
   * so a later conflict is this saver's own stale state, not a takeover.
   */
  #unsettled = false;
  /** The writes, one after the other. */
  #queue: Promise<unknown> = Promise.resolve();
  /**
   * The number of a turn the chat holds open from another engine, as it
   * was read. The first turn here ends it as interrupted in the same write.
   */
  #theirs: number | undefined;

  constructor(options: ChatSaverOptions) {
    this.#store = options.store;
    this.#workspace = options.workspace;
    this.#onTaken = options.onTaken;
    this.#now = options.now ?? Date.now;
    const from = options.from;
    if (from !== undefined) {
      const { reading } = from;
      this.#chat = from;
      // Turns are numbered in the chat from 0, the open one included.
      this.#turns = reading.turns.length;
      this.#remembered = new Map(reading.memory);
      this.#theirs = from.token === null ? reading.open?.turn : undefined;
      if (reading.end?.kind === 'stopped') {
        // Nothing after that line was saved: the chat is not known to its end.
        this.#state = 'stopped';
        this.#why = reading.end.why;
      }
    }
  }

  get state(): SavingState {
    return this.#state;
  }

  /** Why saving stopped, once it did. */
  get stopped(): SavingStopped | undefined {
    return this.#why;
  }

  /** The id of the chat, once it was made. */
  get chat(): string | undefined {
    return this.#chat?.identity.chat;
  }

  /**
   * Starts a turn. The chat is made with the first turn, so that a
   * conversation in which nothing was said leaves none. The provider may be
   * asked once this has settled, whatever its outcome.
   */
  begin(start: StartOfTurn): Promise<void> {
    return this.#next(async () => {
      if (this.#state !== 'saving') {
        return;
      }
      const open = this.#open;
      if (open !== undefined) {
        // A turn begun before the last one ended: neither can be told apart.
        open.stopped ??= 'failed';
        return;
      }
      const turn = this.#turns;
      // Made before anything is written: a start that is no record makes no chat.
      let body: Readonly<Record<string, unknown>>;
      try {
        body = turnStartBody({ ...start, turn, at: this.#now() });
      } catch {
        this.#stop('failed');
        return;
      }
      if (this.#chat === undefined) {
        const made = await this.#store.createChat(this.#workspace, this.#now());
        if (made.outcome !== 'done') {
          // Nothing was made, so there is nothing to say it in.
          this.#stop(reasonOf(made.outcome));
          return;
        }
        this.#chat = made.value;
      }
      // Notes that waited are written first: the turn says it tells them.
      if (!(await this.#flush())) {
        return;
      }
      const theirs = this.#theirs;
      const stored = await this.#write((chat, op) =>
        theirs === undefined
          ? this.#store.reserveTurn(chat, body, op)
          : this.#store.takeOver(
              chat,
              turnEndBody({ turn: theirs, outcome: 'interrupted', why: 'core-stopped' }),
              body,
              op,
            ),
      );
      if (stored === 'done') {
        this.#theirs = undefined;
        this.#turns += 1;
        this.#open = { turn, steps: 0 };
      } else if (stored !== 'taken' && theirs !== undefined) {
        // Nothing is written between turns while another engine's turn is
        // open: saving stops without a word, and the turn goes on in memory.
        this.#stop(stored);
      } else if (stored !== 'taken') {
        await this.#sayStopped(stored);
      }
    });
  }

  /**
   * Adds a message of the open turn, with what the adapters noted since
   * the step before. Settles once it is stored, or once saving stopped.
   */
  step(
    message: ChatMessage,
    extra: StepOfTurn,
    memory: ReadonlyMap<string, string>,
  ): Promise<void> {
    return this.#next(async () => {
      const open = this.#open;
      if (this.#state !== 'saving' || open === undefined || open.stopped !== undefined) {
        return;
      }
      let body: Readonly<Record<string, unknown>>;
      try {
        body = stepBody({ ...extra, turn: open.turn, index: open.steps, message, at: this.#now() });
      } catch {
        // A message that is no record cannot be saved, nor anything after it.
        open.stopped = 'failed';
        return;
      }
      const notes = this.#notesSince(memory);
      const stored = await this.#write((chat, op) =>
        this.#store.appendStep(
          chat,
          body,
          notes.map(([key, value]) => ({ key, value })),
          op,
        ),
      );
      if (stored === 'done') {
        open.steps += 1;
        for (const [key, value] of notes) {
          if (value === null) {
            this.#remembered.delete(key);
          } else {
            this.#remembered.set(key, value);
          }
        }
      } else if (stored !== 'taken') {
        // Said with the end of the turn: the one write a full store still takes.
        open.stopped = stored;
      }
    });
  }

  /** Keeps what stands in place of the conversation for the model from here on. Settles as a step does. */
  shortened(lead: readonly string[]): Promise<void> {
    return this.#next(async () => {
      const open = this.#open;
      if (this.#state !== 'saving' || open === undefined || open.stopped !== undefined) {
        return;
      }
      const body = shortenedBody(open.turn, lead);
      const stored = await this.#write((chat, op) => this.#store.appendShortening(chat, body, op));
      if (stored !== 'done' && stored !== 'taken') {
        open.stopped = stored;
      }
    });
  }

  /**
   * Whether a change may go ahead: not when another window holds the chat.
   * Gives the reason when it may not. A chat that is not saved does not
   * hold a change back.
   */
  async held(): Promise<string | undefined> {
    await this.#queue;
    if (this.#state === 'taken') {
      return TAKEN_OVER;
    }
    const chat = this.#chat;
    if (this.#state !== 'saving' || this.#open === undefined || chat === undefined) {
      return undefined;
    }
    const asked = await this.#store.presence(chat);
    if (asked.outcome === 'done' && !asked.value.held) {
      this.#take();
      return TAKEN_OVER;
    }
    return undefined;
  }

  /**
   * Ends the open turn. A turn in which saving stopped ends as not saved,
   * with the line that says why.
   */
  finish(end: EndOfTurn): Promise<void> {
    return this.#next(async () => {
      const open = this.#open;
      if (this.#state !== 'saving' || open === undefined) {
        return;
      }
      this.#open = undefined;
      let stopped = open.stopped;
      if (stopped === undefined) {
        let body: Readonly<Record<string, unknown>> | undefined;
        try {
          body = turnEndBody({ ...end, turn: open.turn, at: this.#now() } as TurnEnd);
        } catch {
          stopped = 'failed';
        }
        if (body !== undefined) {
          const ending = body;
          const stored = await this.#write((chat, op) => this.#store.finishTurn(chat, ending, op));
          if (stored === 'done') {
            await this.#flush();
            return;
          }
          if (stored === 'taken') {
            return;
          }
          stopped = stored;
        }
      }
      // The short end, which always fits, says that the turn was not saved and why.
      const why = stopped ?? 'failed';
      const short = turnEndBody({ turn: open.turn, outcome: 'not-saved', why });
      await this.#write((chat, op) => this.#store.finishTurn(chat, short, op, { why }));
      this.#stop(why);
    });
  }

  /**
   * Keeps a note to tell with the next message. Written between turns: one
   * that comes while a turn runs, or before the chat is made, waits until
   * the turn has ended or the next one begins.
   */
  /** Resolves once the writes asked for so far have ended, however they ended. */
  settled(): Promise<void> {
    return this.#queue.then(
      () => undefined,
      () => undefined,
    );
  }

  between(note: string): Promise<void> {
    this.#waiting.push(note);
    return this.#next(async () => {
      await this.#flush();
    });
  }

  /**
   * Writes the notes that wait, when no turn is open. Says whether saving
   * goes on.
   */
  async #flush(): Promise<boolean> {
    if (this.#state !== 'saving') {
      return false;
    }
    if (
      this.#waiting.length === 0 ||
      this.#chat === undefined ||
      this.#open !== undefined ||
      // A turn of another engine is open: notes wait until it is taken over.
      this.#theirs !== undefined
    ) {
      return true;
    }
    const notes = this.#waiting.splice(0);
    const stored = await this.#write((chat, op) =>
      this.#store.writeBetween(
        chat,
        notes.map((note) => ['pending', pendingBody(note)] as const),
        op,
      ),
    );
    if (stored === 'done') {
      return true;
    }
    if (stored !== 'taken') {
      await this.#sayStopped(stored);
    }
    return false;
  }

  /** Runs work after every write before it, and never rejects. */
  #next(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work).catch(() => {
      // A write that throws is one that was not stored.
      if (this.#state === 'saving') {
        this.#stop('failed');
      }
    });
    this.#queue = run;
    return run;
  }

  /**
   * Makes one write, asked again once under the same name when its outcome
   * is not known or the store was busy: a repeat is answered from the
   * store's receipt and is never done twice.
   */
  async #write(
    write: (chat: CheckedChat, op: string) => Promise<ChatOutcome<CheckedChat>>,
  ): Promise<'done' | 'taken' | SavingStopped> {
    const chat = this.#chat;
    if (chat === undefined) {
      return 'failed';
    }
    const op = ChatStore.newOperation();
    let stored = await write(chat, op);
    if (stored.outcome === 'unknown' || stored.outcome === 'busy') {
      // A busy store is given a moment: asked again at once, it is busy still.
      if (stored.outcome === 'busy') {
        await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
      }
      stored = await write(chat, op);
    }
    if (stored.outcome === 'done') {
      this.#chat = stored.value;
      return 'done';
    }
    if (stored.outcome === 'unknown') {
      this.#unsettled = true;
      return 'failed';
    }
    if (stored.outcome === 'deleted' || (stored.outcome === 'conflict' && !this.#unsettled)) {
      this.#take();
      return 'taken';
    }
    return reasonOf(stored.outcome);
  }

  /** Says, between turns, that saving stopped, and stops. */
  async #sayStopped(why: SavingStopped): Promise<void> {
    await this.#write((chat, op) => this.#store.writeBetween(chat, [['stopped', { why }]], op));
    this.#stop(why);
  }

  #stop(why: SavingStopped): void {
    // A chat another window holds stays told as such.
    if (this.#state === 'taken') {
      return;
    }
    this.#state = 'stopped';
    this.#why = why;
    this.#open = undefined;
  }

  #take(): void {
    if (this.#state === 'taken') {
      return;
    }
    this.#state = 'taken';
    this.#open = undefined;
    this.#onTaken?.();
  }

  /** What the adapters noted since the chat last heard: changed values, and nothing for removed ones. */
  #notesSince(memory: ReadonlyMap<string, string>): [string, string | null][] {
    const notes: [string, string | null][] = [];
    for (const [key, value] of memory) {
      if (this.#remembered.get(key) !== value) {
        notes.push([key, value]);
      }
    }
    for (const key of this.#remembered.keys()) {
      if (!memory.has(key)) {
        notes.push([key, null]);
      }
    }
    return notes;
  }
}
