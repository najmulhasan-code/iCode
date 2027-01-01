import { constants } from 'node:fs';
import { access, lstat, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  type ChangeRecorder,
  EDIT_LIMITS,
  alone,
  hashOf,
  putInPlace,
  readForChange,
} from '../tools/editTools.js';
import type { ReadLedger } from '../tools/fileTools.js';
import { MAX_REVIEW_FILES, MAX_REVIEW_FILE_BYTES, type RequestId } from '@icode/protocol';
import { ALREADY_BACK, IN_THE_WAY, NOT_A_FILE } from './snapshotStore.js';
import {
  type KeptSide,
  type KeptSides,
  MAX_REVIEW_BYTES,
  NOT_KEPT_BEFORE,
  PAST_WHAT_IS_SHOWN,
  TOO_LARGE_TO_SHOW,
  type TurnSides,
} from './turnReview.js';

/** The name a turn is kept under: the id of its request, a text and a number apart. */
export const turnKey = (id: RequestId): string => JSON.stringify(id);

// What a conversation keeps so that the changes of a turn can be taken
// back: for each file the turn changed, what it held before the turn, and
// the hash each change left. Kept in memory within a number of bytes, for
// the latest turns that changed files, and gone when the engine ends.
//
// Changes are taken back inside a later turn. What that turn puts back is
// then a change of its own, kept like any other, so taking back is itself
// taken back the same way. What is kept of the earlier turn stays as it is:
// whether it can be taken back is only ever read from the disk.

/** The limits of what is kept for undo. */
const UNDO_LIMITS = {
  /** The most bytes of content from before the turns that are kept. */
  maxBytes: 32 * 1024 * 1024,
} as const;

/** A file of the workspace, by its folder as the client gave it and the path from there. */
export interface FileName {
  readonly folder: string;
  /** With forward slashes. */
  readonly path: string;
}

/** One name for a folder and a path in it, which no other two give. */
export const nameOf = ({ folder, path }: FileName): string => JSON.stringify([folder, path]);

/** What is kept of one reply that changed files. */
export interface KeptReply {
  /** The name of its turn. */
  readonly turn: string;
  /** Its number in the conversation, from 1. It never changes. */
  readonly number: number;
  /** The message of the person it answered. */
  readonly said: string;
  readonly files: readonly (FileName & {
    /** Set for a file that changed while a command ran: the change may be the person's. */
    readonly uncertain?: true;
  })[];
  /** The numbers of the replies whose changes it took back. */
  readonly tookBack: readonly number[];
  /**
   * Set when `files` can be short, since the copies were not there in time
   * or failed: `command` of what a command changed, `all` of everything the
   * reply changed.
   */
  readonly gap?: 'command' | 'all';
}

/** Which changes are to be taken back. */
export interface TakeBack {
  /** The turns. Whatever their order here, the latest is taken back first. */
  readonly turns: readonly string[];
  /** Whether a file is meant. Every file, when left out. */
  readonly wanted?: (file: FileName) => boolean;
  /**
   * Whether a file is taken back although work of the person may be in it:
   * it changed while a command ran, or something else changed it during the
   * turn or since. Only on their word.
   */
  readonly allowed?: (file: FileName) => boolean;
  /**
   * By the name of a file, the hash of what it held when the person was
   * asked, or nothing when it was not there. Their word counts for that
   * alone: a file that holds anything else by now is left. Kept up to date
   * with what is put back.
   */
  readonly seen?: Map<string, string | undefined>;
  /** Asked before each file: why no more is taken back, such as a stop, or nothing. */
  readonly stop?: () => string | undefined;
}

/** What became of one file of one turn that was taken back. */
export interface UndoneFile extends FileName {
  /** Put back to what it held, taken away because the turn made it, or left as it is. */
  readonly state: 'restored' | 'removed' | 'left';
  /** Why it was left, in words for the person. */
  readonly why?: string;
}

export const CHANGED_DURING = 'something else changed it during that reply';
export const CHANGED_SINCE = 'it was changed since';
/** Said of a file that no longer holds what the person agreed to lose. */
export const CHANGED_WHILE_ASKED = 'it was changed while the person was asked about it';
export const FAILED = 'it could not be put back for now';
/** Said of a file that is left because the reply that takes it back could not keep what it holds now. */
export const NOT_KEPT_NOW = 'what it holds now could not be kept, so this could not be undone';
const TOO_LARGE = 'what it held before was too large to keep';
const NOT_READ = 'it cannot be read as it is now';
export const GONE = 'it is no longer there';
const LET_GO = 'what it held before is no longer kept';
/** No yes puts such a file back: iCode has nothing left to put there. */
const CHANGED_AND_LET_GO = `${CHANGED_DURING}, and ${LET_GO}`;

/** Whether a file still holds what it held when the person was asked about it, where they were. */
export function asSeen(asked: TakeBack, file: FileName, hash: string | undefined): boolean {
  const name = nameOf(file);
  return asked.seen?.has(name) !== true || asked.seen.get(name) === hash;
}

interface KeptFile extends FileName {
  readonly real: string;
  /** Whether the file was there before the turn. */
  readonly existed: boolean;
  /** What it held before the turn, when it was there and that could be kept. */
  before: Uint8Array | undefined;
  /** The hash the last change of the turn left, or nothing when it took the file away. */
  last: string | undefined;
  /** Why it cannot be put back, when it cannot. */
  broken: string | undefined;
}

interface KeptTurn {
  readonly turn: string;
  readonly number: number;
  readonly said: string;
  readonly files: Map<string, KeptFile>;
  readonly tookBack: Set<number>;
  bytes: number;
}

/**
 * The changes of the latest turns of one conversation that changed files,
 * and the way to take them back. Given to the tools that change files,
 * which tell it of every change they make.
 */
export class TurnChanges implements ChangeRecorder {
  readonly #ledger: ReadLedger;
  readonly #maxBytes: number;
  /** The turn that runs, with its number and the message it answers. */
  #running: { readonly turn: string; readonly number: number; readonly said: string } | undefined;
  /** By the name of the turn, the oldest first. */
  readonly #kept = new Map<string, KeptTurn>();
  /** How many turns have begun. */
  #count = 0;

  constructor(ledger: ReadLedger, maxBytes: number = UNDO_LIMITS.maxBytes) {
    this.#ledger = ledger;
    this.#maxBytes = maxBytes;
  }

  /**
   * Says that a turn begins: the changes made from now on are its changes.
   *
   * @param said The message of the person it answers.
   * @param number Its number in the conversation. By default the next one.
   */
  begin(turn: string, said = '', number = this.#count + 1): void {
    // A name that is used again names the new turn: what was kept under
    // it is of a turn that can no longer be asked for.
    this.#kept.delete(turn);
    this.#count = number;
    this.#running = { turn, number, said };
  }

  /**
   * Says that the turn has ended: a change made from now on belongs to no
   * turn, and is not kept. With the name of a turn, only that turn is
   * ended: said late, after the next turn began, it ends nothing.
   */
  end(turn?: string): void {
    if (turn === undefined || this.#running?.turn === turn) {
      this.#running = undefined;
    }
  }

  /** The turn that runs: another one for every turn, also under a name used again. */
  mark(): unknown {
    return this.#running;
  }

  /** Lets go of what is kept of a turn. */
  forget(turn: string): void {
    this.#kept.delete(turn);
  }

  /** What is kept of the turns before the one that runs, the latest first. Nothing is changed. */
  replies(): readonly KeptReply[] {
    return [...this.#kept.values()]
      .filter((kept) => kept.turn !== this.#running?.turn)
      .map(({ turn, number, said, files, tookBack }) => ({
        turn,
        number,
        said,
        files: [...files.values()].map(({ folder, path }) => ({ folder, path })),
        tookBack: [...tookBack],
      }))
      .reverse();
  }

  /** The files kept of a turn, in the order the turn first changed them. Nothing is changed. */
  files(turn: string): KeptReply['files'] {
    return [...(this.#kept.get(turn)?.files.values() ?? [])].map(({ folder, path }) => ({
      folder,
      path,
    }));
  }

  /**
   * What the files of a turn that ended held before it and when it had
   * ended, to be shown. What a file held then is not kept: it is read from
   * the disk while the file still holds it. Nothing is changed.
   *
   * @param only The one file that is asked for. Every file, when left out.
   */
  async sides(turn: string, only?: FileName): Promise<TurnSides | undefined> {
    const kept = this.#kept.get(turn);
    if (kept === undefined || this.#running?.turn === turn) {
      return undefined;
    }
    const order = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);
    const all = [...kept.files.values()]
      // One the turn made and took away again was never there for the person.
      .filter(({ existed, last }) => existed || last !== undefined)
      .filter((file) => only === undefined || nameOf(file) === nameOf(only))
      .sort((one, other) => order(one.folder, other.folder) || order(one.path, other.path));
    const room = { bytes: MAX_REVIEW_BYTES };
    const side = (bytes: Uint8Array): KeptSide => {
      if (bytes.length > MAX_REVIEW_FILE_BYTES || bytes.length > room.bytes) {
        const why = bytes.length > room.bytes ? PAST_WHAT_IS_SHOWN : TOO_LARGE_TO_SHOW;
        return { state: 'unavailable', why };
      }
      room.bytes -= bytes.length;
      return { state: 'file', bytes };
    };
    const files: KeptSides[] = [];
    for (const { folder, path, real, existed, before, last, broken } of all.slice(
      0,
      MAX_REVIEW_FILES,
    )) {
      let after: KeptSide = { state: 'absent' };
      if (last !== undefined) {
        const now = (await wayTo(real)) === undefined ? await readForChange(real, path) : undefined;
        after =
          now !== undefined && 'bytes' in now && hashOf(now.bytes) === last
            ? side(now.bytes)
            : { state: 'unavailable', why: CHANGED_SINCE };
      }
      files.push({
        folder,
        path,
        before: !existed
          ? { state: 'absent' }
          : before === undefined
            ? { state: 'unavailable', why: broken ?? NOT_KEPT_BEFORE }
            : side(before),
        after,
      });
    }
    return { files, more: Math.max(0, all.length - MAX_REVIEW_FILES) };
  }

  /** The bytes that can still be kept for the turn that runs: every other turn may be let go for it. */
  #room(): number {
    const running = this.#running === undefined ? undefined : this.#kept.get(this.#running.turn);
    return this.#maxBytes - (running?.bytes ?? 0);
  }

  canKeep(real: string, before: Uint8Array | undefined): boolean {
    if (this.#running === undefined) {
      return false;
    }
    const file = this.#kept.get(this.#running.turn)?.files.get(real);
    if (file !== undefined) {
      // Changed by this turn before: it can be put back as long as nothing
      // else has changed it in between.
      const hash = before === undefined ? undefined : hashOf(before);
      return file.broken === undefined && hash === file.last;
    }
    return (before?.length ?? 0) <= this.#room();
  }

  made(change: Parameters<ChangeRecorder['made']>[0]): void {
    const running = this.#running;
    // A change worked out in a turn that has ended is of no turn: it is
    // never counted to the turn that runs when it is made at last.
    if (running === undefined || change.mark !== running) {
      return;
    }
    const kept: KeptTurn = this.#kept.get(running.turn) ?? {
      ...running,
      files: new Map<string, KeptFile>(),
      tookBack: new Set<number>(),
      bytes: 0,
    };
    this.#kept.set(running.turn, kept);
    if (change.takesBack !== undefined) {
      kept.tookBack.add(change.takesBack);
    }
    const file = kept.files.get(change.real);
    if (file === undefined) {
      const size = change.before?.length ?? 0;
      const fits = size <= this.#room();
      if (fits) {
        kept.bytes += size;
      }
      kept.files.set(change.real, {
        real: change.real,
        folder: change.folder,
        path: change.path,
        existed: change.before !== undefined,
        // A copy: the bytes given are the tool's own.
        before: fits && change.before !== undefined ? Uint8Array.from(change.before) : undefined,
        last: change.hashAfter,
        broken: fits ? undefined : TOO_LARGE,
      });
      this.#letGo(kept);
      return;
    }
    // The chain: each change must start from what the one before it left.
    // When it does not, something else changed the file in between, and
    // putting back what the turn found would destroy that.
    if (file.last !== change.hashBefore && file.broken === undefined) {
      file.broken = CHANGED_AND_LET_GO;
      kept.bytes -= file.before?.length ?? 0;
      file.before = undefined;
    }
    file.last = change.hashAfter;
  }

  /** Lets go of the oldest turns until what is kept fits, and never of the given one. */
  #letGo(running: KeptTurn): void {
    let bytes = 0;
    for (const kept of this.#kept.values()) {
      bytes += kept.bytes;
    }
    for (const [turn, kept] of this.#kept) {
      if (bytes <= this.#maxBytes) {
        return;
      }
      if (kept !== running) {
        bytes -= kept.bytes;
        this.#kept.delete(turn);
      }
    }
  }

  /**
   * Takes the changes of earlier turns back, inside the turn that runs, the
   * latest first and file by file. A file is put back only when it still
   * holds what its turn left in it, and only when what it holds now is kept
   * for the turn that runs. Every other file is left as it is and named
   * with the reason.
   *
   * @returns What became of each file that was meant, by turn, or nothing
   *   when no turn runs.
   */
  takeBack(asked: TakeBack): Promise<readonly UndoneFile[] | undefined> {
    return alone(async () => {
      const mark = this.mark();
      if (mark === undefined) {
        return undefined;
      }
      const done: UndoneFile[] = [];
      for (const reply of this.replies()) {
        if (asked.turns.includes(reply.turn)) {
          await this.takeTurn(reply, asked, this, mark, done);
        }
      }
      return done;
    });
  }

  /**
   * Takes one turn back, and adds what became of its files to `done`. To be
   * asked while nothing else writes.
   *
   * @param into What keeps the changes this makes, under `mark`.
   */
  async takeTurn(
    { turn, files }: KeptReply,
    asked: TakeBack,
    into: ChangeRecorder,
    mark: unknown,
    done: UndoneFile[],
  ): Promise<void> {
    const kept = this.#kept.get(turn);
    if (kept === undefined) {
      // Let go for what was put back of a later turn, a moment ago.
      for (const { folder, path } of files) {
        if (asked.wanted?.({ folder, path }) !== false) {
          done.push({ folder, path, state: 'left', why: LET_GO });
        }
      }
      return;
    }
    // A list of its own: what is kept can be let go while this goes on.
    for (const file of [...kept.files.values()]) {
      const { folder, path } = file;
      if (asked.wanted?.(file) === false) {
        continue;
      }
      let state: UndoneFile['state'] = 'left';
      let why: string | undefined;
      const made = (before: Uint8Array | undefined, after: Uint8Array | undefined): void => {
        state = after === undefined ? 'removed' : 'restored';
        this.#ledger.forget(file.real);
        into.made({
          real: file.real,
          folder,
          path,
          before,
          after,
          hashBefore: before === undefined ? undefined : hashOf(before),
          hashAfter: after === undefined ? undefined : hashOf(after),
          mark,
          takesBack: kept.number,
        });
        noteBack(asked, file, after === undefined ? undefined : hashOf(after));
      };
      try {
        why = asked.stop?.() ?? file.broken ?? (await this.#back(file, asked, into, made));
      } catch {
        // Whatever failed, what was done to the file is told as it is.
        why = FAILED;
      }
      // Set by what was made of the file, which the compiler does not follow.
      const became = state as UndoneFile['state'];
      done.push({
        folder,
        path,
        state: became,
        ...(became === 'left' ? { why: why ?? FAILED } : {}),
      });
    }
  }

  /** Takes one file of a turn back. Gives why it was left, or nothing once `made` was told. */
  async #back(
    file: KeptFile,
    asked: TakeBack,
    into: ChangeRecorder,
    made: (before: Uint8Array | undefined, after: Uint8Array | undefined) => void,
  ): Promise<string | undefined> {
    const { real, path, before } = file;
    const anyway = asked.allowed?.(file) === true;
    if (file.existed && before === undefined) {
      // Never the case for a file that was there and is not marked:
      // said all the same, so that nothing is ever put back as empty.
      return TOO_LARGE;
    }
    const blocked = await wayTo(real);
    if (blocked !== undefined) {
      return blocked;
    }
    const gone = await lstat(real).then(
      () => false,
      (error: unknown) => (error as { code?: string }).code === 'ENOENT',
    );
    if (gone) {
      if (!file.existed) {
        return ALREADY_BACK;
      }
      if (!asSeen(asked, file, undefined)) {
        return CHANGED_WHILE_ASKED;
      }
      if ((file.last !== undefined && !anyway) || before === undefined) {
        // A file that was there is not made anew over the person's own taking it away.
        return GONE;
      }
      if (!(await into.canKeep(real, undefined))) {
        return NOT_KEPT_NOW;
      }
      try {
        await mkdir(dirname(real), { recursive: true });
        // Once more, now that every folder on the way is there.
        const now = await wayTo(real);
        if (now !== undefined) {
          return now;
        }
        // Made only when nothing is there: never written over what appeared meanwhile.
        await writeFile(real, before, { flag: 'wx' });
      } catch (error) {
        return (error as { code?: string }).code === 'EEXIST' ? CHANGED_SINCE : FAILED;
      }
      made(undefined, before);
      return undefined;
    }
    const first = await readForChange(real, path);
    if ('content' in first) {
      return NOT_READ;
    }
    const hash = hashOf(first.bytes);
    if (before !== undefined && hash === hashOf(before)) {
      return ALREADY_BACK;
    }
    if (!asSeen(asked, file, hash)) {
      return CHANGED_WHILE_ASKED;
    }
    if (hash !== file.last && !anyway) {
      return CHANGED_SINCE;
    }
    /** What the file holds now: still what it held a moment ago, something else, or not to be read. */
    const look = async (): Promise<'same' | 'changed' | 'unread'> => {
      if ((await wayTo(real)) !== undefined) {
        return 'changed';
      }
      const now = await readForChange(real, path);
      return 'content' in now ? 'unread' : hashOf(now.bytes) === hash ? 'same' : 'changed';
    };
    if (!(await into.canKeep(real, first.bytes))) {
      return NOT_KEPT_NOW;
    }
    if (before === undefined) {
      const taken = await removed(real, look);
      if (taken !== 'removed') {
        return taken === 'changed'
          ? CHANGED_SINCE
          : taken === 'unread'
            ? NOT_READ
            : 'another program holds the file';
      }
      made(first.bytes, undefined);
      return undefined;
    }
    try {
      // A file the person has since kept from being written stays as it is.
      await access(real, constants.W_OK);
    } catch {
      return 'it may not be written';
    }
    const problem = await putInPlace(
      real,
      before,
      first.mode,
      async () => (await look()) === 'same',
      () => false,
    );
    if (problem !== undefined) {
      return problem;
    }
    made(first.bytes, before);
    return undefined;
  }
}

/** Notes what a file holds once it was put back, for the turns that are taken back after it. */
export function noteBack(asked: TakeBack, file: FileName, hash: string | undefined): void {
  const name = nameOf(file);
  if (asked.seen?.has(name) === true) {
    asked.seen.set(name, hash);
  }
}

/**
 * Why nothing may be written or taken away at a place a file was changed
 * at, or nothing. The place was named by the disk then, with every link
 * followed: when the disk now gives another name for its folder, a link
 * stands on the way since, and what lies behind it is not the file that was
 * changed. Folders that are not there are no hindrance.
 */
async function wayTo(real: string): Promise<string | undefined> {
  try {
    if (!(await lstat(real)).isFile()) {
      return NOT_A_FILE;
    }
  } catch {
    // Nothing is there, or its folder tells more.
  }
  for (let folder = dirname(real); ; folder = dirname(folder)) {
    try {
      return (await realpath(folder)) === folder && (await lstat(folder)).isDirectory()
        ? undefined
        : IN_THE_WAY;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || dirname(folder) === folder) {
        return IN_THE_WAY;
      }
      // Not there itself. A link that leads nowhere is there all the same.
      const there = await lstat(folder).then(
        () => true,
        () => false,
      );
      if (there) {
        return IN_THE_WAY;
      }
    }
  }
}

/**
 * Takes a file away, trying again a few times when another program holds it
 * for a moment. Before every try the file is looked at again: while this
 * waited, the person may have saved something else into it.
 */
async function removed(
  real: string,
  look: () => Promise<'same' | 'changed' | 'unread'>,
): Promise<'removed' | 'changed' | 'unread' | 'held'> {
  for (let attempt = 1; ; attempt += 1) {
    const now = await look();
    if (now !== 'same') {
      return now;
    }
    try {
      await unlink(real);
      return 'removed';
    } catch (error) {
      const code = (error as { code?: string }).code;
      const held = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!held || attempt >= EDIT_LIMITS.renameTries) {
        return 'held';
      }
      await wait(EDIT_LIMITS.renameWaitMs);
    }
  }
}
