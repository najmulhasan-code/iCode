import type { ImageRef } from '@icode/protocol';
import { ChatFile, type ChatGroup, refusalOf } from './chatFile.js';
import { deleteImages, saveImage } from './chatImages.js';
import type { ChatLock, ChatLocks } from './chatLock.js';
import type { JournalLine } from './journal.js';
import { imagesIn } from '../images/images.js';
import type { ChatMessage } from '../providers/model.js';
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

// Saves one conversation into the file of its chat as it goes: each turn when
// it starts, each message of the turn as it is added, the end of the turn, and
// the notes told between turns.
//
// The images of a message are saved before the line that names them, and one that
// is not stored is a write that is not stored.
//
// Writes go one at a time, in order. A write that is not stored stops saving
// for good: the chat then says why with a last line, written with the end of
// the turn, and the conversation goes on in memory only. A chat that another
// window went on with is left to it: nothing more is written here.
//
// While a turn runs this window holds the lock of the chat, so that another
// one sees that it is being answered.

export interface ChatPlace {
  readonly group: ChatGroup;
  readonly locks: ChatLocks;
}

/**
 * - `saving`: every write so far was stored.
 * - `stopped`: a write was not stored, and nothing more is saved.
 * - `taken`: another window went on with the chat or deleted it, so what this
 *   window holds of it is no longer the chat.
 */
export type SavingState = 'saving' | 'stopped' | 'taken';

/**
 * Why nothing more is saved. `damaged`: a line before the end of the chat is
 * not as it was written. `newer`: a newer iCode went on with the chat.
 */
export type NotSaving = SavingStopped | 'damaged' | 'newer';

/** What a tool that changes something is told when the chat is no longer this window's. */
export const TAKEN_OVER = 'the chat was taken over in another window';

/** The saver adds its number and time. */
export type EndOfTurn = TurnEnd extends infer End
  ? End extends TurnEnd
    ? Omit<End, 'turn' | 'at'>
    : never
  : never;

/** The saver adds its number and time. */
export type StartOfTurn = Omit<TurnStart, 'turn' | 'at'>;

/** The saver adds the turn, its place and the time. */
export type StepOfTurn = Omit<Step, 'turn' | 'index' | 'at' | 'message'>;

export interface ChatSaverOptions extends ChatPlace {
  /** Told once when another window goes on with the chat, so that the turn can be stopped. */
  readonly onTaken?: () => void;
  /** A saved chat to go on saving into. Without it a chat is made with the first turn. */
  readonly from?: ChatFile;
  /**
   * The person was told that another window answers in the chat: the next
   * message takes it from that window all the same.
   */
  readonly toldHeld?: boolean;
  /** Gives the bytes of an image of the conversation, as base64. */
  readonly imageData?: (id: string) => string | undefined;
  readonly now?: () => number;
}

const BUSY_WAIT_MS = 250;

function reasonOf(outcome: string): SavingStopped {
  return outcome === 'too-large' ? 'too-large' : outcome === 'full' ? 'full' : 'failed';
}

const interrupted = (turn: number): JournalLine => [
  'turn-end',
  turnEndBody({ turn, outcome: 'interrupted', why: 'core-stopped' }),
];

const pending = (note: string): JournalLine => ['pending', pendingBody(note)];

export class ChatSaver {
  readonly #place: ChatPlace;
  readonly #onTaken: (() => void) | undefined;
  readonly #now: () => number;
  readonly #imageData: (id: string) => string | undefined;
  #file: ChatFile | undefined;
  /** Held while a turn runs. Nothing when the disk gave none: the chat file is whole without it. */
  #lock: ChatLock | undefined;
  #evenHeld: boolean;
  #state: SavingState = 'saving';
  #why: NotSaving | undefined;
  #turns = 0;
  /** The open turn: its number, how many steps it wrote, and why saving stopped in it. */
  #open: { turn: number; steps: number; stopped?: SavingStopped } | undefined;
  /** What the adapters remembered, as the chat holds it. */
  #remembered = new Map<string, string>();
  /** Notes to tell that came while no write between turns could be made. */
  readonly #waiting: string[] = [];
  #queue: Promise<unknown> = Promise.resolve();
  /**
   * The number of a turn the chat holds open, as it was read: the window that
   * ran it is gone, or the person goes on in spite of it. The first turn here
   * ends it as interrupted in the same write.
   */
  #theirs: number | undefined;

  constructor(options: ChatSaverOptions) {
    this.#place = options;
    this.#onTaken = options.onTaken;
    this.#evenHeld = options.toldHeld ?? false;
    this.#now = options.now ?? Date.now;
    this.#imageData = options.imageData ?? (() => undefined);
    const from = options.from;
    if (from !== undefined) {
      const { reading, damage, newer } = from;
      this.#file = from;
      // Turns are numbered in the chat from 0, the open one included.
      this.#turns = reading.turns.length;
      this.#remembered = new Map(reading.memory);
      this.#theirs = reading.open?.turn;
      if (newer || damage !== undefined) {
        this.#stop(newer ? 'newer' : 'damaged');
      } else if (reading.end?.kind === 'stopped') {
        // Nothing after that line was saved: the chat is not known to its end.
        this.#stop(reading.end.why);
      }
    }
  }

  get state(): SavingState {
    return this.#state;
  }

  get stopped(): NotSaving | undefined {
    return this.#why;
  }

  /** The name of the chat, once it was made. */
  get chat(): string | undefined {
    return this.#file?.name;
  }

  /**
   * Starts a turn. The chat is made with the first turn, so that a
   * conversation in which nothing was said leaves none. The provider may be
   * asked once this has settled, unless the chat is `taken` then.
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
      const theirs = this.#theirs;
      const lines: readonly JournalLine[] = [
        ...(theirs === undefined ? [] : [interrupted(theirs)]),
        // Notes that waited come first: the turn says that it tells them.
        ...this.#waiting.splice(0).map(pending),
        ['turn-start', body],
      ];
      const images = start.images ?? [];
      const stored = await (this.#file === undefined
        ? this.#make(start.user, lines, images)
        : this.#go(lines, images));
      if (stored === 'done') {
        this.#theirs = undefined;
        this.#turns += 1;
        this.#open = { turn, steps: 0 };
      } else if (stored !== 'taken') {
        await this.#sayStopped(stored);
      }
    });
  }

  async #make(
    words: string,
    lines: readonly JournalLine[],
    images: readonly ImageRef[],
  ): Promise<'done' | 'taken' | SavingStopped> {
    const { group, locks } = this.#place;
    let named: string | undefined;
    const before = async (name: string): Promise<void> => {
      named = name;
      await this.#saveImages(name, images);
    };
    const title = words.trim() === '' ? 'Image' : words;
    const made = await ChatFile.create(group, { at: this.#now(), title, lines, before });
    if (made.outcome !== 'done') {
      if (named !== undefined) {
        await deleteImages(group, named).catch(() => undefined);
      }
      return reasonOf(made.outcome);
    }
    this.#file = made.value;
    const taken = await locks.take(group, made.value.name);
    this.#lock = taken.outcome === 'done' ? taken.value : undefined;
    return 'done';
  }

  /** Goes on in the chat, which this window takes first. */
  async #go(
    lines: readonly JournalLine[],
    images: readonly ImageRef[],
  ): Promise<'done' | 'taken' | SavingStopped> {
    if (!(await this.#takeLock(this.#evenHeld))) {
      this.#take();
      return 'taken';
    }
    this.#evenHeld = false;
    return this.#write(lines, images);
  }

  /** @throws Error of the file system when one of them is not saved. */
  async #saveImages(chat: string, images: readonly ImageRef[]): Promise<void> {
    for (const { id } of images) {
      const data = this.#imageData(id);
      if (data !== undefined) {
        await saveImage(this.#place.group, chat, id, Buffer.from(data, 'base64'));
      }
    }
  }

  /** Takes the lock of the chat. Says no when another window has it. */
  async #takeLock(evenHeld: boolean): Promise<boolean> {
    const name = this.#file?.name;
    if (this.#lock !== undefined || name === undefined) {
      return true;
    }
    const taken = await this.#place.locks.take(this.#place.group, name, { evenHeld });
    this.#lock = taken.outcome === 'done' ? taken.value : undefined;
    return taken.outcome !== 'held';
  }

  #letGo(): void {
    this.#lock?.letGo();
    this.#lock = undefined;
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
      const stored = await this.#write(
        [['step', body], ...notes.map(([key, value]): JournalLine => ['note', { key, value }])],
        imagesIn([message]),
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
        // Said with the end of the turn: the one write a full chat still takes.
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
      const stored = await this.#write([['shortened', shortenedBody(open.turn, lead)]]);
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
    if (this.#lock?.mine() === false) {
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
          const stored = await this.#write([['turn-end', body]]);
          if (stored === 'taken') {
            return;
          }
          if (stored === 'done') {
            await this.#flush();
            this.#letGo();
            return;
          }
          stopped = stored;
        }
      }
      // The short end, which always fits, says that the turn was not saved and why.
      await this.#sayStopped(stopped ?? 'failed');
    });
  }

  /** Resolves once the writes asked for so far have ended, however they ended. */
  settled(): Promise<void> {
    return this.#queue.then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * Keeps a note to tell with the next message. Written between turns: one
   * that comes while a turn runs, before the chat is made, or while another
   * window writes in it, waits until the turn has ended or the next begins.
   */
  between(note: string): Promise<void> {
    this.#waiting.push(note);
    return this.#next(async () => {
      if (this.#canFlush() && (await this.#takeLock(false))) {
        await this.#flush();
        this.#letGo();
      }
    });
  }

  /** Whether notes wait that can be written now: between turns, in a chat that is there. */
  #canFlush(): boolean {
    return (
      this.#state === 'saving' &&
      this.#waiting.length > 0 &&
      this.#file !== undefined &&
      this.#open === undefined &&
      this.#theirs === undefined
    );
  }

  async #flush(): Promise<void> {
    if (!this.#canFlush()) {
      return;
    }
    const stored = await this.#write(this.#waiting.splice(0).map(pending));
    if (stored !== 'done' && stored !== 'taken') {
      await this.#sayStopped(stored);
    }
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

  async #write(
    lines: readonly JournalLine[],
    images: readonly ImageRef[] = [],
  ): Promise<'done' | 'taken' | SavingStopped> {
    const file = this.#file;
    if (file === undefined) {
      return 'failed';
    }
    if (this.#lock?.mine() === false) {
      this.#take();
      return 'taken';
    }
    try {
      await this.#saveImages(file.name, images);
    } catch (error) {
      return reasonOf(refusalOf(error));
    }
    let stored = await file.append(lines);
    if (stored.outcome === 'busy') {
      // Asked again at once, it is busy still.
      await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
      stored = await file.append(lines);
    }
    if (stored.outcome === 'done') {
      return 'done';
    }
    if (stored.outcome === 'missing' && images.length > 0) {
      // Deleted in another window: what was just saved for it belongs to no chat.
      const ids = images.map(({ id }) => id);
      await deleteImages(this.#place.group, file.name, ids).catch(() => undefined);
    }
    if (stored.outcome === 'conflict' || stored.outcome === 'missing') {
      this.#take();
      return 'taken';
    }
    return reasonOf(stored.outcome);
  }

  /**
   * Says with the last lines of the chat that saving stopped, and stops. Of
   * lines that were written together some can have arrived: the turn that is
   * open in the file is the one to end.
   */
  async #sayStopped(why: SavingStopped): Promise<void> {
    const open = this.#file?.state.openTurn;
    await this.#write([
      ...(open === undefined
        ? []
        : [
            open === this.#theirs
              ? interrupted(open)
              : (['turn-end', turnEndBody({ turn: open, outcome: 'not-saved', why })] as const),
          ]),
      ['stopped', { why }],
    ]);
    this.#stop(why);
  }

  #stop(why: NotSaving): void {
    // A chat another window went on with stays told as such.
    if (this.#state !== 'saving') {
      return;
    }
    this.#state = 'stopped';
    this.#why = why;
    this.#open = undefined;
    this.#letGo();
  }

  #take(): void {
    if (this.#state === 'taken') {
      return;
    }
    this.#state = 'taken';
    this.#open = undefined;
    this.#letGo();
    this.#onTaken?.();
  }

  /**
   * What the adapters noted since the chat last heard: changed values, and null
   * for removed ones.
   */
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
