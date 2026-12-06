import { MAX_UNDONE_FILES } from '@icode/protocol';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { type ChangeRecorder, alone, hashOf } from './editTools.js';
import type { ReadLedger } from './fileTools.js';
import { LEFT_FOR_NOW, type Snapshot, type SnapshotStore } from './snapshotStore.js';
import type { UndoneFile } from './turnChanges.js';

// What a conversation keeps so that the changes of a turn can be taken
// back, by snapshots of the folders of the workspace: one taken before the
// first change of the turn, and one when the turn has ended.
//
// Not everything that differs between the two is the turn's: the person
// goes on working while a turn runs. A path counts as changed by the turn
// only when the turn is known to have touched it: a tool that edits wrote
// it, or it changed while a command of the turn ran, which two more
// snapshots around each command show. Every other path is never taken
// back. A file a tool wrote that something else changed during the turn as
// well is left, and named.
//
// A turn that changes nothing takes no snapshot. Kept for every turn that
// changed something, up to a number of turns: then the oldest is let go.

/** One folder of the workspace, and the store of its snapshots. */
export interface SnapshotFolder {
  /** The folder as the disk resolves it. */
  readonly root: string;
  /** The folder as the client gave it. */
  readonly folder: string;
  readonly store: Pick<SnapshotStore, 'take' | 'changed' | 'restore' | 'covers'>;
}

/** How many turns of a conversation are kept. */
export const MAX_KEPT_TURNS = 100;

export const SNAPSHOT_WAITS = {
  /**
   * How long working a change out waits for the snapshot from before. When
   * it takes longer, the change is told as one that cannot be taken back,
   * and the snapshot goes on for the changes after it.
   */
  beforeMs: 5000,
} as const;

const UNSAVED = 'it has unsaved changes in the editor';
const FAILED = 'it could not be taken back for now';
const CHANGED_DURING = 'it was changed by something else during the turn';
/** Said to the store of a path that is not the turn's, or was answered for before. Never told. */
const NOT_ASKED = 'not asked';

/** What is known of the turn that runs. */
interface RunningTurn {
  readonly turn: string;
  /** The snapshots from before its first change, once something asked for them. */
  before: Promise<readonly Snapshot[] | undefined> | undefined;
  /** For each folder, the paths the turn is known to have touched. */
  readonly paths: readonly Set<string>[];
  /** For each folder, the hash the last tool that edits left in a path, while nothing else is known of it. */
  readonly last: readonly Map<string, string>[];
  /** For each folder, the paths something else changed as well. */
  readonly foreign: readonly Set<string>[];
}

interface KeptTurn {
  readonly turn: string;
  /** For each folder, in their order. */
  readonly before: readonly Snapshot[];
  readonly after: readonly Snapshot[];
  /** For each folder, the paths that can still be asked for. */
  readonly paths: readonly Set<string>[];
  readonly foreign: readonly Set<string>[];
  /** A name for the paths kept as they are now: a new one whenever one leaves. */
  stamp: string;
}

const newStamp = (): string => randomBytes(12).toString('hex');

/**
 * The changes of the turns of one conversation that changed something in
 * the workspace, and the way to take each of them back.
 */
export class SnapshotChanges implements ChangeRecorder {
  readonly #folders: readonly SnapshotFolder[];
  readonly #ledger: ReadLedger;
  readonly #log: (text: string) => void;
  readonly #beforeMs: number;
  #running: RunningTurn | undefined;
  /** The work after the turns that ended: over when what they changed is known. */
  #settling: Promise<void> = Promise.resolve();
  /** By the name of the turn, the oldest first. */
  readonly #kept = new Map<string, KeptTurn>();
  /** The changes of every turn are kept, within a number of turns. */
  readonly onlyLast: boolean = false;

  constructor(
    folders: readonly SnapshotFolder[],
    ledger: ReadLedger,
    log: (text: string) => void = () => undefined,
    beforeMs: number = SNAPSHOT_WAITS.beforeMs,
  ) {
    this.#folders = folders;
    this.#ledger = ledger;
    this.#log = log;
    this.#beforeMs = beforeMs;
  }

  /** Says that a turn begins. Nothing is taken yet. */
  begin(turn: string): void {
    // A name that is used again names the new turn.
    this.#kept.delete(turn);
    this.#running = {
      turn,
      before: undefined,
      paths: this.#folders.map(() => new Set<string>()),
      last: this.#folders.map(() => new Map<string, string>()),
      foreign: this.#folders.map(() => new Set<string>()),
    };
  }

  /**
   * Says that the turn has ended. When it touched something, a snapshot is
   * taken now, and what the turn changed is kept. This goes on after the
   * call: `files` and `undo` wait for it.
   */
  end(turn?: string): void {
    const running = this.#running;
    if (running === undefined || (turn !== undefined && running.turn !== turn)) {
      return;
    }
    this.#running = undefined;
    this.#settling = this.#settling.then(() => this.#settle(running));
  }

  /** A snapshot of every folder, in their order. */
  async #takeAll(): Promise<readonly Snapshot[]> {
    const taken: Snapshot[] = [];
    for (const { store } of this.#folders) {
      taken.push(await store.take());
    }
    return taken;
  }

  /** The folder a real path belongs to, the innermost when folders lie in one another, and the path from it. */
  #locate(real: string): { at: number; path: string } | undefined {
    let found: { at: number; path: string; depth: number } | undefined;
    for (const [at, { root }] of this.#folders.entries()) {
      const way = relative(root, real);
      if (way !== '' && way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)) {
        if (found === undefined || root.length > found.depth) {
          found = { at, path: way.split(sep).join('/'), depth: root.length };
        }
      }
    }
    return found;
  }

  /** Whether a path of a folder belongs to that folder, and to none that lies in it. */
  #owns(at: number, path: string): boolean {
    const root = this.#folders[at]?.root;
    return root !== undefined && this.#locate(join(root, path))?.at === at;
  }

  async #settle(running: RunningTurn): Promise<void> {
    try {
      const before = await running.before;
      if (before === undefined || running.paths.every((paths) => paths.size === 0)) {
        return;
      }
      // A file a tool wrote must still hold what the tool left: the last
      // look for something else that changed it during the turn.
      for (const [at, { root }] of this.#folders.entries()) {
        for (const [path, hash] of running.last[at] ?? []) {
          const now = await readFile(join(root, path)).then(hashOf, () => undefined);
          if (now !== hash) {
            running.foreign[at]?.add(path);
          }
        }
      }
      let after: readonly Snapshot[];
      try {
        after = await this.#takeAll();
      } catch {
        // Once more: another program may have held the store for a moment.
        after = await this.#takeAll();
      }
      const paths: Set<string>[] = [];
      let count = 0;
      for (const [at, { store }] of this.#folders.entries()) {
        const touched = running.paths[at] ?? new Set<string>();
        const changed = await store.changed(before[at]?.id ?? '', after[at]?.id ?? '');
        const kept = new Set(
          changed
            .map((one) => one.path)
            .filter((path) => touched.has(path) && this.#owns(at, path)),
        );
        paths.push(kept);
        count += kept.size;
      }
      if (count === 0) {
        return;
      }
      if (count > MAX_UNDONE_FILES) {
        this.#log('a turn changed more files than can be taken back');
        return;
      }
      this.#kept.set(running.turn, {
        turn: running.turn,
        before,
        after,
        paths,
        foreign: running.foreign,
        stamp: newStamp(),
      });
      for (const oldest of this.#kept.keys()) {
        if (this.#kept.size <= MAX_KEPT_TURNS) {
          break;
        }
        this.#kept.delete(oldest);
      }
    } catch {
      this.#log('what a turn changed could not be kept');
    }
  }

  /**
   * The snapshots from before the turn that runs, taken when first asked
   * for. One that failed is tried again when asked for again.
   */
  #taken(running: RunningTurn): Promise<readonly Snapshot[] | undefined> {
    running.before ??= this.#settling.then(async () => {
      try {
        return await this.#takeAll();
      } catch {
        this.#log('no snapshot could be taken before a change');
        running.before = undefined;
        return undefined;
      }
    });
    return running.before;
  }

  /**
   * Runs a command of the turn between two snapshots, so that what changed
   * while it ran counts as the turn's. The command runs also when no
   * snapshot can be taken: what it changed is then not taken back.
   */
  async aroundCommand<T>(run: () => Promise<T>): Promise<T> {
    const running = this.#running;
    if (running === undefined) {
      return run();
    }
    const first = running.before === undefined;
    const before = await this.#taken(running);
    // The snapshot from before the turn is the one from before its first change.
    const start =
      before === undefined || first ? before : await this.#takeAll().catch(() => undefined);
    try {
      return await run();
    } finally {
      const end = start === undefined ? undefined : await this.#takeAll().catch(() => undefined);
      if (start === undefined || end === undefined) {
        this.#log('what a command changed is not known');
      } else {
        for (const [at, { store }] of this.#folders.entries()) {
          const changed = await store
            .changed(start[at]?.id ?? '', end[at]?.id ?? '')
            .catch(() => []);
          for (const { path } of changed) {
            running.paths[at]?.add(path);
            // The command may have written it: what a tool left there counts no longer.
            running.last[at]?.delete(path);
          }
        }
      }
    }
  }

  async canKeep(real: string): Promise<boolean> {
    const running = this.#running;
    const found = this.#locate(real);
    if (running === undefined || found === undefined) {
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
      }, this.#beforeMs);
    });
    const before = await Promise.race([this.#taken(running), late]);
    clearTimeout(timer);
    const snapshot = before?.[found.at];
    const store = this.#folders[found.at]?.store;
    if (snapshot === undefined || store === undefined) {
      return false;
    }
    try {
      return await store.covers(snapshot, found.path);
    } catch {
      return false;
    }
  }

  /** The turn that runs: a change worked out in it is of it, and of no later one. */
  mark(): unknown {
    return this.#running;
  }

  made(change: {
    readonly real: string;
    readonly hashBefore: string | undefined;
    readonly hashAfter: string;
    readonly mark: unknown;
  }): void {
    const running = this.#running;
    const found = this.#locate(change.real);
    if (running === undefined || change.mark !== running || found === undefined) {
      return;
    }
    const { at, path } = found;
    const last = running.last[at]?.get(path);
    // Each change of a tool starts from what the one before it left. When
    // it does not, something else changed the file in between.
    if (last !== undefined && last !== change.hashBefore) {
      running.foreign[at]?.add(path);
    }
    running.last[at]?.set(path, change.hashAfter);
    running.paths[at]?.add(path);
  }

  /** Lets go of everything that is kept, as when the conversation is closed. */
  drop(): void {
    this.#kept.clear();
  }

  /** Whether anything is kept of a turn. Asked once `files` or `undo` has answered. */
  keeps(turn: string): boolean {
    return this.#kept.has(turn);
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
    return this.#kept.get(turn) ?? 'nothing-kept';
  }

  /**
   * The paths a turn changed that can still be asked for, with a name for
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
   * what is left of it. Afterwards `keeps` says whether anything is.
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
        const why = (path: string): string | undefined =>
          !paths.has(path)
            ? NOT_ASKED
            : kept.foreign[at]?.has(path) === true
              ? CHANGED_DURING
              : open[at]?.has(path) === true
                ? UNSAVED
                : undefined;
        try {
          for (const result of await store.restore(before, after, why)) {
            const { path, state } = result;
            if (!paths.has(path)) {
              continue;
            }
            done.push({
              folder,
              path,
              state,
              ...(result.why === undefined ? {} : { why: result.why }),
            });
            const forNow =
              state === 'left' &&
              result.why !== undefined &&
              (result.why === UNSAVED || LEFT_FOR_NOW.has(result.why));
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
      if (this.#kept.get(turn) === kept && kept.paths.every((paths) => paths.size === 0)) {
        this.#kept.delete(turn);
      }
      return done;
    });
  }
}
