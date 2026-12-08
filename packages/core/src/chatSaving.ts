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
  stepBody,
  turnEndBody,
  turnStartBody,
} from './sessionRecords.js';

/** What the saver needs of the store. Replaced in tests. */
export type SavingStore = Pick<
  ChatStore,
  'createChat' | 'reserveTurn' | 'appendStep' | 'finishTurn' | 'writeBetween' | 'presence'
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
  readonly now?: () => number;
}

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
  /** The writes, one after the other. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: ChatSaverOptions) {
    this.#store = options.store;
    this.#workspace = options.workspace;
    this.#onTaken = options.onTaken;
    this.#now = options.now ?? Date.now;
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
      if (this.#chat === undefined) {
        const made = await this.#store.createChat(this.#workspace, this.#now());
        if (made.outcome !== 'done') {
          // Nothing was made, so there is nothing to say it in.
          this.#stop(reasonOf(made.outcome));
          return;
        }
        this.#chat = made.value;
      }
      const turn = this.#turns;
      const body = turnStartBody({ ...start, turn, at: this.#now() });
      const stored = await this.#write((chat, op) => this.#store.reserveTurn(chat, body, op));
      if (stored === 'done') {
        this.#turns += 1;
        this.#open = { turn, steps: 0 };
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
      const body = stepBody({
        ...extra,
        turn: open.turn,
        index: open.steps,
        message,
        at: this.#now(),
      });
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
      const stopped = open.stopped;
      if (stopped !== undefined) {
        const body = turnEndBody({ turn: open.turn, outcome: 'not-saved', why: stopped });
        await this.#write((chat, op) => this.#store.finishTurn(chat, body, op, { why: stopped }));
        this.#stop(stopped);
        return;
      }
      const body = turnEndBody({ ...end, turn: open.turn, at: this.#now() } as TurnEnd);
      const stored = await this.#write((chat, op) => this.#store.finishTurn(chat, body, op));
      if (stored !== 'done' && stored !== 'taken') {
        // The turn stays open in the chat; a reader keeps what acted of it.
        this.#stop(stored);
      }
    });
  }

  /** Keeps a note to tell with the next message, between turns. */
  between(note: string): Promise<void> {
    return this.#next(async () => {
      if (this.#state !== 'saving' || this.#chat === undefined || this.#open !== undefined) {
        return;
      }
      const stored = await this.#write((chat, op) =>
        this.#store.writeBetween(chat, [['pending', pendingBody(note)]], op),
      );
      if (stored !== 'done' && stored !== 'taken') {
        await this.#sayStopped(stored);
      }
    });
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
      stored = await write(chat, op);
    }
    if (stored.outcome === 'done') {
      this.#chat = stored.value;
      return 'done';
    }
    if (stored.outcome === 'conflict' || stored.outcome === 'deleted') {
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
