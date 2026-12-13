import { MAX_REVIEW_FILES, MAX_REVIEW_FILE_BYTES } from '@icode/protocol';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, unlink } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import {
  type ChangeRecorder,
  EDIT_LIMITS,
  alone,
  hashOf,
  putInPlace,
  readForChange,
} from './editTools.js';
import type { ReadLedger } from './fileTools.js';
import {
  type BeforeBytes,
  type KeptReview,
  MAX_REVIEW_BYTES,
  NOT_KEPT_BEFORE,
  NOT_OF_TURN,
  TOO_LARGE_TO_SHOW,
  beforeOfBytes,
} from './turnReview.js';

// What a conversation keeps so that the changes of a turn can be taken
// back: for each file the turn changed, what it held before the turn, and
// the hash each change left. Kept for the last turn that changed files, in
// memory, and gone when the engine ends.

/** The limits of what is kept for undo. */
export const UNDO_LIMITS = {
  /** The most bytes of content from before a turn that are kept. */
  maxBytes: 32 * 1024 * 1024,
} as const;

/** What became of one file when a turn was taken back. */
export interface UndoneFile {
  /** The folder of the workspace the file is in, as the client gave it. */
  readonly folder: string;
  /** The path of the file from that folder, with forward slashes. */
  readonly path: string;
  /** Put back to what it held, taken away because the turn made it, or left as it is. */
  readonly state: 'restored' | 'removed' | 'left';
  /** Why it was left, in words for the person. */
  readonly why?: string;
}

const CHANGED_DURING = 'it was changed by something else during the turn';
const CHANGED_SINCE = 'it was changed since the turn';
const TOO_LARGE = 'what it held before was too large to keep';
const NOT_READ = 'it cannot be read as it is now';
const UNSAVED = 'it has unsaved changes in the editor';
const FAILED = 'it could not be taken back for now';

interface KeptFile {
  readonly real: string;
  readonly folder: string;
  readonly path: string;
  /** Whether the file was there before the turn. */
  readonly existed: boolean;
  /** What it held before the turn, when it was there and that could be kept. */
  before: Uint8Array | undefined;
  /** The hash the last change of the turn left. */
  last: string;
  /** Why it cannot be put back, when it cannot. */
  broken: string | undefined;
}

interface KeptTurn {
  readonly turn: string;
  readonly files: Map<string, KeptFile>;
  bytes: number;
  /** A name for the files kept as they are now: a new one whenever a file joins or leaves. */
  stamp: string;
}

const newStamp = (): string => randomBytes(12).toString('hex');

/** One name for a folder and a path in it, which no other two give. */
const nameOf = (folder: string, path: string): string => JSON.stringify([folder, path]);

/**
 * The changes of the last turn of one conversation that changed files, and
 * the way to take them back. Given to the tools that change files, which
 * tell it of every change they make.
 */
export class TurnChanges implements ChangeRecorder {
  readonly #ledger: ReadLedger;
  readonly #maxBytes: number;
  #running: string | undefined;
  /** The mark of the turn that runs: a new one for every turn, also under a name used again. */
  #mark: object | undefined;
  #kept: KeptTurn | undefined;

  constructor(ledger: ReadLedger, maxBytes: number = UNDO_LIMITS.maxBytes) {
    this.#ledger = ledger;
    this.#maxBytes = maxBytes;
  }

  /** Says that a turn begins: the changes made from now on are its changes. */
  begin(turn: string): void {
    // A name that is used again names the new turn: what was kept under
    // it is of a turn that can no longer be asked for.
    if (this.#kept?.turn === turn) {
      this.#kept = undefined;
    }
    this.#running = turn;
    this.#mark = {};
  }

  /**
   * Says that the turn has ended: a change made from now on belongs to no
   * turn, and is not kept. With the name of a turn, only that turn is
   * ended: said late, after the next turn began, it ends nothing.
   */
  end(turn?: string): void {
    if (turn === undefined || this.#running === turn) {
      this.#running = undefined;
      this.#mark = undefined;
    }
  }

  mark(): unknown {
    return this.#mark;
  }

  /** Lets go of everything that is kept, as when the conversation is closed. */
  drop(): void {
    this.#kept = undefined;
  }

  /** The turn whose changes are kept, when there is one. */
  get turn(): string | undefined {
    return this.#kept?.turn;
  }

  /** The changes of one turn are kept: those of the last that changed a file. */
  readonly onlyLast: boolean = true;

  /** Whether anything is kept of a turn. */
  keeps(turn: string): boolean {
    return this.#kept?.turn === turn;
  }

  /** What is kept of the turn that runs, when it has changed a file already. */
  #ofRunning(): KeptTurn | undefined {
    return this.#kept !== undefined && this.#kept.turn === this.#running ? this.#kept : undefined;
  }

  canKeep(real: string, before: Uint8Array | undefined): boolean {
    if (this.#running === undefined) {
      return false;
    }
    const kept = this.#ofRunning();
    const file = kept?.files.get(real);
    if (file !== undefined) {
      // Changed by this turn before: it can be put back as long as nothing
      // else has changed it in between.
      return file.broken === undefined && before !== undefined && hashOf(before) === file.last;
    }
    return (kept?.bytes ?? 0) + (before?.length ?? 0) <= this.#maxBytes;
  }

  made(change: {
    readonly real: string;
    readonly folder: string;
    readonly path: string;
    readonly before: Uint8Array | undefined;
    readonly hashBefore: string | undefined;
    readonly hashAfter: string;
    readonly mark: unknown;
  }): void {
    // A change worked out in a turn that has ended is of no turn: it is
    // never counted to the turn that runs when it is made at last.
    if (this.#running === undefined || change.mark !== this.#mark) {
      return;
    }
    // The first change of a turn lets go of what was kept of the turn before.
    const kept: KeptTurn = this.#ofRunning() ?? {
      turn: this.#running,
      files: new Map<string, KeptFile>(),
      bytes: 0,
      stamp: newStamp(),
    };
    this.#kept = kept;
    const file = kept.files.get(change.real);
    if (file === undefined) {
      kept.stamp = newStamp();
      const size = change.before?.length ?? 0;
      const fits = kept.bytes + size <= this.#maxBytes;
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
      return;
    }
    // The chain: each change must start from what the one before it left.
    // When it does not, something else changed the file in between, and
    // putting back what the turn found would destroy that.
    if (file.last !== change.hashBefore && file.broken === undefined) {
      file.broken = CHANGED_DURING;
      kept.bytes -= file.before?.length ?? 0;
      file.before = undefined;
    }
    file.last = change.hashAfter;
  }

  /**
   * The files kept of a turn, in the order the turn first changed them,
   * with a name for exactly this list, which `undo` asks for. Nothing is
   * changed.
   *
   * @returns `running` while a turn of the conversation runs, and
   *   `nothing-kept` when that turn's changes are not kept.
   */
  files(turn: string):
    | {
        readonly stamp: string;
        readonly files: readonly { readonly folder: string; readonly path: string }[];
      }
    | 'running'
    | 'nothing-kept' {
    if (this.#running !== undefined) {
      return 'running';
    }
    const kept = this.#kept;
    if (kept?.turn !== turn) {
      return 'nothing-kept';
    }
    return {
      stamp: kept.stamp,
      files: [...kept.files.values()].map(({ folder, path }) => ({ folder, path })),
    };
  }

  /**
   * What each file kept of a turn held before it, for a review, up to the
   * most one review names. Nothing is changed.
   */
  review(turn: string): KeptReview | 'running' | 'nothing-kept' {
    if (this.#running !== undefined) {
      return 'running';
    }
    const kept = this.#kept;
    if (kept?.turn !== turn) {
      return 'nothing-kept';
    }
    // By folder, and by path in each, as the snapshots give them.
    const order = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);
    const all = [...kept.files.values()].sort(
      (one, other) => order(one.folder, other.folder) || order(one.path, other.path),
    );
    const budget = { left: MAX_REVIEW_BYTES };
    return {
      stamp: kept.stamp,
      files: all.slice(0, MAX_REVIEW_FILES).map(({ folder, path, existed, before, broken }) => ({
        folder,
        path,
        before: !existed
          ? { state: 'absent' as const }
          : before === undefined
            ? { state: 'unavailable' as const, why: broken ?? NOT_KEPT_BEFORE }
            : beforeOfBytes(before, budget),
      })),
      more: Math.max(0, all.length - MAX_REVIEW_FILES),
    };
  }

  /** The bytes one file kept of a turn held before it. Nothing is changed. */
  beforeOf(turn: string, stamp: string, folder: string, path: string): BeforeBytes {
    if (this.#running !== undefined) {
      return 'running';
    }
    const kept = this.#kept;
    if (kept?.turn !== turn) {
      return 'nothing-kept';
    }
    if (kept.stamp !== stamp) {
      return 'out-of-date';
    }
    // Kept by the real path: found by the folder and path the client names.
    const file = [...kept.files.values()].find((one) => one.folder === folder && one.path === path);
    if (file === undefined) {
      return { why: NOT_OF_TURN };
    }
    if (!file.existed || file.before === undefined) {
      return { why: file.broken ?? NOT_KEPT_BEFORE };
    }
    return file.before.length > MAX_REVIEW_FILE_BYTES ? { why: TOO_LARGE_TO_SHOW } : file.before;
  }

  /**
   * Takes the changes of a turn back, file by file. A file is put back only
   * when it still holds what the turn left in it. Every other file is left
   * as it is and named with the reason.
   *
   * A file that was put back, or that can never be, is let go of. A file
   * that could not be put back for now, because it could not be read or
   * another program held it, stays kept: the turn can be taken back again
   * for what is left of it.
   *
   * Afterwards `turn` says whether anything of it is still kept.
   *
   * @param stamp The name `files` gave the list that was looked at.
   * @param unsaved The files of that list that are open in the editor with
   *   changes that are not saved. Such a file is left for now: what is on
   *   the disk is not what the person is working on.
   * @returns What became of each file. `running` while a turn of the
   *   conversation runs, `nothing-kept` when that turn's changes are not
   *   kept, and `out-of-date` when what is kept is no longer the list that
   *   was looked at, or a file named as unsaved is not of it: nothing is
   *   changed then.
   */
  undo(
    turn: string,
    stamp: string,
    unsaved: readonly { readonly folder: string; readonly path: string }[],
  ): Promise<readonly UndoneFile[] | 'running' | 'nothing-kept' | 'out-of-date'> {
    return alone(async () => {
      if (this.#running !== undefined) {
        return 'running';
      }
      const kept = this.#kept;
      if (kept?.turn !== turn) {
        return 'nothing-kept';
      }
      // Looked at here, once nothing else writes: the list that was looked
      // at for unsaved changes must be the one that is taken back.
      if (kept.stamp !== stamp) {
        return 'out-of-date';
      }
      const ofTurn = new Set(
        [...kept.files.values()].map((file) => nameOf(file.folder, file.path)),
      );
      const open = new Set(unsaved.map(({ folder, path }) => nameOf(folder, path)));
      if ([...open].some((name) => !ofTurn.has(name))) {
        return 'out-of-date';
      }
      // From here on files may leave what is kept, however this ends: the
      // name of the list that was looked at counts no longer.
      kept.stamp = newStamp();
      const done: UndoneFile[] = [];
      for (const file of [...kept.files.values()]) {
        const { folder, path } = file;
        const told = done.length;
        try {
          await this.#back(kept, file, open.has(nameOf(folder, path)), done);
        } catch {
          // Whatever failed, the files before this one are answered for.
          // This one stays kept, unless what became of it was said already.
          if (done.length === told) {
            done.push({ folder, path, state: 'left', why: FAILED });
          }
        }
      }
      if (this.#kept === kept && kept.files.size === 0) {
        this.#kept = undefined;
      }
      return done;
    });
  }

  /** Takes one file of a turn back, and adds what became of it to `done`. */
  async #back(kept: KeptTurn, file: KeptFile, unsaved: boolean, done: UndoneFile[]): Promise<void> {
    const { real, folder, path } = file;
    /** Left for good: nothing of it is kept any longer. */
    const left = (why: string): void => {
      kept.files.delete(real);
      done.push({ folder, path, state: 'left', why });
    };
    /** Left for now: it stays kept, and can be asked for again. */
    const leftForNow = (why: string): void => {
      done.push({ folder, path, state: 'left', why });
    };
    if (file.broken !== undefined) {
      left(file.broken);
      return;
    }
    if (unsaved) {
      leftForNow(UNSAVED);
      return;
    }
    /** What the file holds now: still what the turn left, something else, or not to be read. */
    const look = async (): Promise<{ mode: number } | 'changed' | 'unread'> => {
      const now = await readForChange(real, path);
      if ('content' in now) {
        return 'unread';
      }
      return hashOf(now.bytes) === file.last ? { mode: now.mode } : 'changed';
    };
    // Gone: a file the turn made is then as taking it back would leave
    // it, and a file that was there is not made anew over the person's
    // own taking it away.
    const gone = await lstat(real).then(
      () => false,
      (error: unknown) => (error as { code?: string }).code === 'ENOENT',
    );
    if (gone) {
      if (file.existed) {
        left('it is no longer there');
      } else {
        kept.files.delete(real);
        this.#ledger.forget(real);
        done.push({ folder, path, state: 'removed' });
      }
      return;
    }
    const now = await look();
    if (now === 'changed') {
      left(CHANGED_SINCE);
      return;
    }
    if (now === 'unread') {
      leftForNow(NOT_READ);
      return;
    }
    if (!file.existed) {
      const taken = await removed(real, look);
      if (taken === 'changed') {
        left(CHANGED_SINCE);
        return;
      }
      if (taken !== 'removed') {
        leftForNow(taken === 'unread' ? NOT_READ : 'another program holds the file');
        return;
      }
      kept.files.delete(real);
      this.#ledger.forget(real);
      done.push({ folder, path, state: 'removed' });
      return;
    }
    if (file.before === undefined) {
      // Never the case for a file that was there and is not marked:
      // said all the same, so that nothing is ever put back as empty.
      left(TOO_LARGE);
      return;
    }
    try {
      // A file the person has since kept from being written stays as it is.
      await access(real, constants.W_OK);
    } catch {
      leftForNow('it may not be written');
      return;
    }
    const problem = await putInPlace(
      real,
      file.before,
      now.mode,
      async () => typeof (await look()) === 'object',
      () => false,
    );
    if (problem !== undefined) {
      leftForNow(problem);
      return;
    }
    kept.files.delete(real);
    this.#ledger.forget(real);
    done.push({ folder, path, state: 'restored' });
  }
}

/**
 * Takes a file away, trying again a few times when another program holds it
 * for a moment. Before every try the file is looked at again: while this
 * waited, the person may have saved something else into it.
 */
async function removed(
  real: string,
  look: () => Promise<object | 'changed' | 'unread'>,
): Promise<'removed' | 'changed' | 'unread' | 'held'> {
  for (let attempt = 1; ; attempt += 1) {
    const now = await look();
    if (typeof now !== 'object') {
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
