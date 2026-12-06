import { MAX_UNDONE_FILES } from '@icode/protocol';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { type ChangeRecorder, alone } from './editTools.js';
import type { ReadLedger } from './fileTools.js';
import { LEFT_FOR_NOW, type Snapshot, type SnapshotStore } from './snapshotStore.js';
import type { UndoneFile } from './turnChanges.js';

// What a conversation keeps so that the changes of a turn can be taken
// back, by snapshots of the folders of the workspace: one taken before the
// first change of the turn, and one when the turn has ended. What differs
// between the two is what the turn did, whoever did it: a tool that edits,
// or a command. A turn that changes nothing takes no snapshot.
//
// Kept for the last turn that changed something.

/** One folder of the workspace, and the store of its snapshots. */
export interface SnapshotFolder {
  /** The folder as the disk resolves it. */
  readonly root: string;
  /** The folder as the client gave it. */
  readonly folder: string;
  readonly store: Pick<SnapshotStore, 'take' | 'changed' | 'restore' | 'covers'>;
}

const UNSAVED = 'it has unsaved changes in the editor';
const FAILED = 'it could not be taken back for now';
/** Said to the store of a path that was answered for before. Never told. */
const ANSWERED = 'answered';

interface KeptTurn {
  readonly turn: string;
  /** For each folder, in their order. */
  readonly before: readonly Snapshot[];
  readonly after: readonly Snapshot[];
  /** For each folder, the paths that can still be taken back. */
  readonly paths: readonly Set<string>[];
  /** A name for the paths kept as they are now: a new one whenever one leaves. */
  stamp: string;
}

const newStamp = (): string => randomBytes(12).toString('hex');

/**
 * The changes of the last turn of one conversation that changed something
 * in the workspace, and the way to take them back.
 */
export class SnapshotChanges implements ChangeRecorder {
  readonly #folders: readonly SnapshotFolder[];
  readonly #ledger: ReadLedger;
  readonly #log: (text: string) => void;
  #running: string | undefined;
  /** The snapshots from before the turn that runs, once something asked for them. */
  #before: Promise<readonly Snapshot[] | undefined> | undefined;
  /** The work after the turns that ended: over when what they changed is known. */
  #settling: Promise<void> = Promise.resolve();
  #kept: KeptTurn | undefined;

  constructor(
    folders: readonly SnapshotFolder[],
    ledger: ReadLedger,
    log: (text: string) => void = () => undefined,
  ) {
    this.#folders = folders;
    this.#ledger = ledger;
    this.#log = log;
  }

  /** Says that a turn begins. Nothing is taken yet. */
  begin(turn: string): void {
    if (this.#kept?.turn === turn) {
      this.#kept = undefined;
    }
    this.#running = turn;
    this.#before = undefined;
  }

  /**
   * Says that the turn has ended. When it took a snapshot, another is taken
   * now, and what differs is kept as what the turn changed. This goes on
   * after the call: `files` and `undo` wait for it.
   */
  end(turn?: string): void {
    if (turn !== undefined && this.#running !== turn) {
      return;
    }
    const name = this.#running;
    const before = this.#before;
    this.#running = undefined;
    this.#before = undefined;
    if (name === undefined || before === undefined) {
      return;
    }
    this.#settling = this.#settling.then(() => this.#settle(name, before));
  }

  async #settle(turn: string, taking: Promise<readonly Snapshot[] | undefined>): Promise<void> {
    try {
      const before = await taking;
      if (before === undefined) {
        return;
      }
      const after: Snapshot[] = [];
      const paths: Set<string>[] = [];
      let count = 0;
      for (const [at, { store }] of this.#folders.entries()) {
        const taken = await store.take();
        after.push(taken);
        const changed = await store.changed(before[at]?.id ?? '', taken.id);
        paths.push(new Set(changed.map((one) => one.path)));
        count += changed.length;
      }
      // A turn that changed nothing leaves what is kept of the one before.
      if (count === 0) {
        return;
      }
      if (count > MAX_UNDONE_FILES) {
        this.#log('a turn changed more files than can be taken back');
        this.#kept = undefined;
        return;
      }
      this.#kept = { turn, before, after, paths, stamp: newStamp() };
    } catch {
      this.#log('what a turn changed could not be kept');
    }
  }

  /** The snapshots from before the turn that runs, taken when first asked for. */
  #taken(): Promise<readonly Snapshot[] | undefined> {
    if (this.#running === undefined) {
      return Promise.resolve(undefined);
    }
    this.#before ??= this.#settling.then(async () => {
      try {
        const taken: Snapshot[] = [];
        for (const { store } of this.#folders) {
          taken.push(await store.take());
        }
        return taken;
      } catch {
        this.#log('no snapshot could be taken before a change');
        return undefined;
      }
    });
    return this.#before;
  }

  /** To be waited for before anything changes the workspace that is no tool for files. */
  async beforeChange(): Promise<void> {
    await this.#taken();
  }

  /** The folder a real path is in, and the path from it with forward slashes. */
  #locate(real: string): { at: number; path: string } | undefined {
    for (const [at, { root }] of this.#folders.entries()) {
      const way = relative(root, real);
      if (way !== '' && way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)) {
        return { at, path: way.split(sep).join('/') };
      }
    }
    return undefined;
  }

  async canKeep(real: string): Promise<boolean> {
    const found = this.#locate(real);
    if (found === undefined) {
      return false;
    }
    const before = (await this.#taken())?.[found.at];
    const store = this.#folders[found.at]?.store;
    if (before === undefined || store === undefined) {
      return false;
    }
    try {
      return await store.covers(before, found.path);
    } catch {
      return false;
    }
  }

  /** The snapshots hold what a change did: nothing is kept of it here. */
  mark(): unknown {
    return undefined;
  }

  made(): void {
    // See `mark`.
  }

  /** Lets go of everything that is kept, as when the conversation is closed. */
  drop(): void {
    this.#kept = undefined;
  }

  /** The turn whose changes are kept, when there is one. */
  get turn(): string | undefined {
    return this.#kept?.turn;
  }

  /** What is kept of a turn, once the work after the turns that ended is over. */
  async #keptOf(turn: string): Promise<KeptTurn | 'running' | 'nothing-kept'> {
    const runs = (): boolean => this.#running !== undefined;
    if (runs()) {
      return 'running';
    }
    await this.#settling;
    // A turn may have begun meanwhile.
    if (runs()) {
      return 'running';
    }
    return this.#kept?.turn === turn ? this.#kept : 'nothing-kept';
  }

  /**
   * The paths a turn changed that can still be taken back, with a name for
   * exactly this list, which `undo` asks for. Nothing is changed.
   */
  async files(turn: string): Promise<
    | {
        readonly stamp: string;
        readonly files: readonly { readonly folder: string; readonly path: string }[];
      }
    | 'running'
    | 'nothing-kept'
  > {
    const kept = await this.#keptOf(turn);
    if (typeof kept === 'string') {
      return kept;
    }
    return {
      stamp: kept.stamp,
      files: this.#folders.flatMap(({ folder }, at) =>
        [...(kept.paths[at] ?? [])].map((path) => ({ folder, path })),
      ),
    };
  }

  /**
   * Takes the changes of a turn back, path by path, by the rule of the
   * store: a path is written or removed only when the disk shows what the
   * turn left there. Every other path is left as it is and named with the
   * reason.
   *
   * A path that could not be taken back for now, or is open with changes
   * that are not saved, stays kept: the turn can be taken back again for
   * what is left of it. Afterwards `turn` says whether anything is.
   *
   * @returns As `TurnChanges.undo` does.
   */
  undo(
    turn: string,
    stamp: string,
    unsaved: readonly { readonly folder: string; readonly path: string }[],
  ): Promise<readonly UndoneFile[] | 'running' | 'nothing-kept' | 'out-of-date'> {
    return alone(async () => {
      const kept = await this.#keptOf(turn);
      if (typeof kept === 'string') {
        return kept;
      }
      if (kept.stamp !== stamp) {
        return 'out-of-date';
      }
      const open = this.#folders.map(() => new Set<string>());
      for (const { folder, path } of unsaved) {
        const at = this.#folders.findIndex(
          (one, index) => one.folder === folder && kept.paths[index]?.has(path) === true,
        );
        if (at < 0) {
          return 'out-of-date';
        }
        open[at]?.add(path);
      }
      // From here on paths may leave what is kept, however this ends.
      kept.stamp = newStamp();
      const done: UndoneFile[] = [];
      for (const [at, { root, folder, store }] of this.#folders.entries()) {
        const paths = kept.paths[at];
        const [before, after] = [kept.before[at], kept.after[at]];
        if (
          paths === undefined ||
          paths.size === 0 ||
          before === undefined ||
          after === undefined
        ) {
          continue;
        }
        try {
          const results = await store.restore(before, after, (path) =>
            !paths.has(path) ? ANSWERED : open[at]?.has(path) === true ? UNSAVED : undefined,
          );
          for (const { path, state, why } of results) {
            if (!paths.has(path)) {
              continue;
            }
            done.push({ folder, path, state, ...(why === undefined ? {} : { why }) });
            const forNow =
              state === 'left' && why !== undefined && (why === UNSAVED || LEFT_FOR_NOW.has(why));
            if (!forNow) {
              paths.delete(path);
            }
            if (state !== 'left') {
              // What the conversation was shown of the file holds no longer.
              this.#ledger.forget(join(root, path));
            }
          }
        } catch {
          // The paths of this folder stay kept, and are answered for.
          for (const path of paths) {
            done.push({ folder, path, state: 'left', why: FAILED });
          }
        }
      }
      if (this.#kept === kept && kept.paths.every((paths) => paths.size === 0)) {
        this.#kept = undefined;
      }
      return done;
    });
  }
}
