import { MAX_REVIEW_FILES, MAX_REVIEW_FILE_BYTES, MAX_UNDONE_FILES } from '@icode/protocol';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { type ChangeRecorder, alone, hashOf } from '../tools/editTools.js';
import type { ReadLedger } from '../tools/fileTools.js';
import {
  type ChangedPath,
  NOT_SEEN_BEFORE,
  type RestoreHooks,
  type RestoredPath,
  type Snapshot,
  type SnapshotStore,
  isLeftOut,
} from './snapshotStore.js';
import {
  CHANGED_DURING,
  CHANGED_SINCE,
  CHANGED_WHILE_ASKED,
  FAILED,
  type FileName,
  type KeptReply,
  NOT_KEPT_NOW,
  type TakeBack,
  TurnChanges,
  type UndoneFile,
  asSeen,
  nameOf,
  noteBack,
} from './turnChanges.js';
import {
  type KeptSide,
  type KeptSides,
  LEFT_OUT,
  MAX_REVIEW_BYTES,
  NAME_NOT_READ,
  NOT_A_FILE,
  NOT_KEPT_BEFORE,
  PAST_WHAT_IS_SHOWN,
  TOO_LARGE_TO_SHOW,
  type TurnSides,
} from './turnReview.js';
import { type WriteRecord, writeKey } from './writeRecord.js';

// What a conversation keeps so that the changes of a turn can be taken
// back, by snapshots of the folders of the workspace: one taken before the
// first change of the turn, and one when the turn has ended.
//
// Not everything that differs between the two is the turn's: the person
// goes on working while a turn runs. So a path is taken back only when
// every step from what the first snapshot holds to what the last one holds
// is known to be the turn's:
//
// - A tool that edits wrote it. What the tool found there must be what the
//   turn last knew of the path: what the snapshot from before holds, what
//   the tool before it left, or what the snapshot after a command holds.
//   Otherwise something else wrote it in between, and it is left.
// - What the last snapshot holds of a path must be what the turn last knew
//   of it as well: what the last tool left there, or what the snapshot
//   after the last command holds. The last snapshot itself is asked, and
//   never the disk a moment before: the person may save in between.
// - It changed while a command of the turn ran, which two more snapshots
//   around each command show. That the command changed it is not known:
//   the person may have saved it in that time. Such a path is uncertain.
//   It is named as such, and left unless the one who asks says to take
//   it back as well. A file that is gone is put back without that:
//   nothing of the person can be lost by it.
//
// Every other path is never taken back.
//
// Changes are taken back inside a later turn, and what that puts on the
// disk is a change of that turn: told as a tool that edits tells its own.
// So taking back can be taken back the same way, and nothing kept of the
// earlier turn has to change for it.
//
// A turn that changes nothing takes no snapshot. Kept for every turn that
// changed something, up to a number of turns: then the oldest is let go.

export interface SnapshotFolder {
  /** The folder as the disk resolves it. */
  readonly root: string;
  /** The folder as the client gave it. */
  readonly folder: string;
  readonly store: Pick<
    SnapshotStore,
    | 'take'
    | 'changed'
    | 'restore'
    | 'covers'
    | 'holds'
    | 'idOf'
    | 'unseen'
    | 'entriesAt'
    | 'contentsOf'
  >;
}

const MAX_KEPT_TURNS = 100;

export const SNAPSHOT_WAITS = {
  /**
   * How long working a change out waits for the snapshot from before. When
   * it takes longer, the change is told as one that cannot be taken back,
   * and the snapshot goes on for the changes after it.
   */
  beforeMs: 5000,
} as const;

/** Said of a path that only the word of the person takes back. */
export const UNCERTAIN = 'it changed while a command ran, so the work of the person may be in it';
/** Said to the store of a path that is not the turn's, or was answered for before. Never told. */
const NOT_ASKED = 'not asked';

interface RunningTurn {
  readonly turn: string;
  /** Its number in the conversation, from 1. */
  readonly number: number;
  /** The message of the person it answers. */
  readonly said: string;
  /** The numbers of the turns whose changes it took back. */
  readonly tookBack: Set<number>;
  /**
   * How the changes of the turn are kept, decided at its first change and
   * for all of it: by snapshots, or in memory when the snapshot from before
   * was not there in time. Changes of one turn are never kept in both ways.
   */
  mode: 'snapshots' | 'memory' | undefined;
  /** The snapshots from before its first change, once something asked for them. */
  before: Promise<readonly Snapshot[] | undefined> | undefined;
  /** For each folder, the paths the turn is known to have touched. */
  readonly paths: readonly Set<string>[];
  /**
   * For each folder, the name the store gives what the last tool left in a
   * path, or nothing when it took the file away: while nothing else is
   * known of the path.
   */
  readonly lastId: readonly Map<string, string | undefined>[];
  /** For each folder, the snapshot after the last command during which a path changed. */
  readonly byCommand: readonly Map<string, Snapshot>[];
  /**
   * What a tool found in a path that no tool had written since the turn
   * last knew of it: to be held against the snapshot that says what the
   * turn knew, once the turn has ended.
   */
  readonly found: {
    readonly at: number;
    readonly path: string;
    /** The snapshot after a command, or nothing for the one from before the turn. */
    readonly known: Snapshot | undefined;
    /** The name the store gives what the tool found, or nothing for a file that was not there. */
    readonly id: string | undefined;
  }[];
  /** For each folder, the paths something else changed as well. */
  readonly foreign: readonly Set<string>[];
  /** Paths a command filled with something the snapshot from before has no copy of. */
  readonly unseen: readonly Set<string>[];
  /** For each folder, the paths that changed while a command ran. */
  readonly uncertain: readonly Set<string>[];
}

interface KeptTurn {
  readonly turn: string;
  readonly number: number;
  readonly said: string;
  readonly tookBack: ReadonlySet<number>;
  /** For each folder, in their order. */
  readonly before: readonly Snapshot[];
  readonly after: readonly Snapshot[];
  readonly paths: readonly Set<string>[];
  readonly foreign: readonly Set<string>[];
  readonly unseen: readonly Set<string>[];
  readonly uncertain: readonly Set<string>[];
}

export class SnapshotChanges implements ChangeRecorder {
  readonly #folders: readonly SnapshotFolder[];
  readonly #ledger: ReadLedger;
  readonly #log: (text: string) => void;
  readonly #beforeMs: number;
  /** When the conversations of the workspace wrote, shared by all of them. */
  readonly #writes: WriteRecord | undefined;
  #running: RunningTurn | undefined;
  /** The work after the turns that ended: over when what they changed is known. */
  #settling: Promise<void> = Promise.resolve();
  /** By the name of the turn, the oldest first. */
  readonly #kept = new Map<string, KeptTurn>();
  /** The turns whose list of files can be short, by name, the oldest first. */
  readonly #gaps = new Map<
    string,
    Pick<KeptReply, 'turn' | 'number' | 'said'> & { readonly gap: 'command' | 'all' }
  >();
  /**
   * Keeps the changes of a turn for which no snapshot was there in time: those
   * of its tools that edit, in memory. A slow or failing store then costs what
   * a command changed, and nothing else.
   */
  readonly #memory: TurnChanges;
  /** The files its tools made, each with the hash of what they left in it. */
  readonly #own = new Map<string, string>();
  #count = 0;

  constructor(
    folders: readonly SnapshotFolder[],
    ledger: ReadLedger,
    log: (text: string) => void = () => undefined,
    beforeMs: number = SNAPSHOT_WAITS.beforeMs,
    writes?: WriteRecord,
  ) {
    this.#folders = folders;
    this.#ledger = ledger;
    this.#log = log;
    this.#beforeMs = beforeMs;
    this.#writes = writes;
    this.#memory = new TurnChanges(ledger);
  }

  /**
   * Takes no snapshot yet.
   *
   * @param said The message of the person it answers.
   */
  begin(turn: string, said = ''): void {
    // A name that is used again names the new turn.
    this.#kept.delete(turn);
    this.#gaps.delete(turn);
    this.#memory.forget(turn);
    this.#count += 1;
    this.#running = {
      turn,
      number: this.#count,
      said,
      tookBack: new Set<number>(),
      mode: undefined,
      before: undefined,
      paths: this.#folders.map(() => new Set<string>()),
      lastId: this.#folders.map(() => new Map<string, string | undefined>()),
      byCommand: this.#folders.map(() => new Map<string, Snapshot>()),
      found: [],
      foreign: this.#folders.map(() => new Set<string>()),
      unseen: this.#folders.map(() => new Set<string>()),
      uncertain: this.#folders.map(() => new Set<string>()),
    };
  }

  /**
   * Says that the turn has ended. When it touched something, a snapshot is
   * taken now, and what the turn changed is kept. This goes on after the
   * call: `files` and `takeBack` wait for it.
   */
  end(turn?: string): void {
    const running = this.#running;
    if (running === undefined || (turn !== undefined && running.turn !== turn)) {
      return;
    }
    this.#running = undefined;
    if (running.mode === 'memory') {
      this.#memory.end(running.turn);
      return;
    }
    this.#settling = this.#settling.then(() => this.#settle(running));
  }

  /** Notes that not everything a turn changed is kept, so that nobody takes its list for whole. */
  #short({ turn, number, said }: RunningTurn, gap: 'command' | 'all'): void {
    this.#gaps.set(turn, { turn, number, said, gap });
    for (const oldest of this.#gaps.keys()) {
      if (this.#gaps.size <= MAX_KEPT_TURNS) {
        break;
      }
      this.#gaps.delete(oldest);
    }
  }

  /**
   * The snapshots from before the turn, when they are there in time. For a
   * turn that has no change yet, this decides how its changes are kept.
   */
  async #before(running: RunningTurn): Promise<readonly Snapshot[] | undefined> {
    if (running.mode === 'memory') {
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
      }, this.#beforeMs);
    });
    const before = await Promise.race([this.#taken(running), late]);
    clearTimeout(timer);
    // A turn that ended during the wait is decided no more: nothing of it
    // is begun anywhere.
    if (running.mode === undefined && this.#running === running) {
      running.mode = before === undefined ? 'memory' : 'snapshots';
      if (running.mode === 'memory') {
        this.#log('no snapshot in time: the changes of this turn are kept in memory');
        this.#memory.begin(running.turn, running.said, running.number);
      }
    }
    return running.mode === 'snapshots' ? before : undefined;
  }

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
      // What a tool found in a path must be what the turn knew of it.
      // Otherwise something else wrote it before the tool did.
      const known = new Map<Snapshot, Map<number, string[]>>();
      for (const { at, path, known: from } of running.found) {
        const snapshot = from ?? before[at];
        if (snapshot !== undefined) {
          const ofSnapshot = known.get(snapshot) ?? new Map<number, string[]>();
          known.set(snapshot, ofSnapshot);
          ofSnapshot.set(at, [...(ofSnapshot.get(at) ?? []), path]);
        }
      }
      const held = new Map<Snapshot, Map<number, ReadonlyMap<string, string | undefined>>>();
      for (const [snapshot, ofSnapshot] of known) {
        const ofFolders = new Map<number, ReadonlyMap<string, string | undefined>>();
        held.set(snapshot, ofFolders);
        for (const [at, paths] of ofSnapshot) {
          const store = this.#folders[at]?.store;
          if (store !== undefined) {
            ofFolders.set(at, await store.holds(snapshot, paths));
          }
        }
      }
      for (const { at, path, known: from, id } of running.found) {
        const snapshot = from ?? before[at];
        const holds = snapshot === undefined ? undefined : held.get(snapshot)?.get(at);
        if (holds === undefined || holds.get(path) !== id) {
          running.foreign[at]?.add(path);
        }
      }
      let after: readonly Snapshot[];
      try {
        after = await this.#takeAll();
      } catch {
        // Once more: another program may have held the store for a moment.
        after = await this.#takeAll();
      }
      // What the last snapshot holds of a path must be what the turn last
      // knew of it: what the last tool left, or what the snapshot after the
      // last command holds. Otherwise something else wrote it since.
      for (const [at, { store }] of this.#folders.entries()) {
        const last = after[at];
        const byTool = running.lastId[at] ?? new Map<string, string | undefined>();
        const byCommand = new Map<Snapshot, string[]>();
        for (const [path, snapshot] of running.byCommand[at] ?? []) {
          if (!byTool.has(path)) {
            byCommand.set(snapshot, [...(byCommand.get(snapshot) ?? []), path]);
          }
        }
        const expected = new Map<string, string | undefined>(byTool);
        for (const [snapshot, paths] of byCommand) {
          for (const [path, id] of await store.holds(snapshot, paths)) {
            expected.set(path, id);
          }
        }
        if (last === undefined || expected.size === 0) {
          continue;
        }
        const holds = await store.holds(last, [...expected.keys()]);
        for (const [path, id] of expected) {
          if (holds.get(path) !== id) {
            running.foreign[at]?.add(path);
          }
        }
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
        this.#short(running, 'all');
        return;
      }
      this.#kept.set(running.turn, {
        turn: running.turn,
        number: running.number,
        said: running.said,
        tookBack: running.tookBack,
        before,
        after,
        paths,
        foreign: running.foreign,
        unseen: running.unseen,
        uncertain: running.uncertain,
      });
      for (const oldest of this.#kept.keys()) {
        if (this.#kept.size <= MAX_KEPT_TURNS) {
          break;
        }
        this.#kept.delete(oldest);
      }
    } catch {
      this.#log('what a turn changed could not be kept');
      this.#short(running, 'all');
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
   * while it ran is known. The command runs also when no snapshot can be
   * taken: what it changed is then not taken back.
   *
   * @param notKept Told when that is so, before this gives what the command gave.
   * @param changed Told what changed while it ran and was not written by another conversation.
   */
  async aroundCommand<T>(
    run: () => Promise<T>,
    notKept: () => void = () => undefined,
    changed: (files: readonly (FileName & Pick<ChangedPath, 'kind'>)[]) => void = () => undefined,
  ): Promise<T> {
    const running = this.#running;
    if (running === undefined) {
      return run();
    }
    // Other conversations learn by the window that this one may write
    // anything while it is open, and this one learns what they wrote.
    const window = this.#writes?.window(this);
    try {
      return await this.#around(
        running,
        run,
        window,
        () => {
          this.#short(running, 'command');
          notKept();
        },
        changed,
      );
    } finally {
      window?.end();
    }
  }

  async #around<T>(
    running: RunningTurn,
    run: () => Promise<T>,
    window: ReturnType<WriteRecord['window']> | undefined,
    notKept: () => void,
    tellChanged: (files: readonly (FileName & Pick<ChangedPath, 'kind'>)[]) => void,
  ): Promise<T> {
    const first = running.before === undefined;
    // Not waited for longer than for a change: the command is not held up
    // by a store that is slow, and is then not taken back.
    const before = await this.#before(running);
    if (running.mode === 'memory') {
      try {
        return await run();
      } finally {
        notKept();
      }
    }
    // The snapshot from before the turn is the one from before its first change.
    const start =
      before === undefined || first ? before : await this.#takeAll().catch(() => undefined);
    try {
      return await run();
    } finally {
      const end = start === undefined ? undefined : await this.#takeAll().catch(() => undefined);
      if (start === undefined || end === undefined) {
        this.#log('what a command changed is not known');
        notKept();
      } else {
        // What another conversation wrote while the command ran is theirs.
        const others = window?.others();
        for (const [at, { root, folder, store }] of this.#folders.entries()) {
          const changed = await store.changed(start[at]?.id ?? '', end[at]?.id ?? '').catch(() => {
            this.#log('what a command changed is not known');
            notKept();
            return [];
          });
          tellChanged(
            changed
              .filter(
                ({ path }) =>
                  this.#owns(at, path) && others?.paths.has(writeKey(join(root, path))) !== true,
              )
              .map(({ path, kind }) => ({ folder, path, kind })),
          );
          // What a path held when the command started must be what the turn
          // last knew of it: what the last tool left, what the snapshot
          // after the command before holds, or what the one from before
          // the turn holds. Otherwise something else wrote it in between,
          // and it is left whatever is asked.
          const startOf = start[at];
          const byTool = running.lastId[at];
          const known = new Map<Snapshot, string[]>();
          for (const { path } of changed) {
            const from = running.byCommand[at]?.get(path) ?? before?.[at];
            if (byTool?.has(path) !== true && from !== undefined) {
              known.set(from, [...(known.get(from) ?? []), path]);
            }
          }
          try {
            const expected = new Map<string, string | undefined>();
            for (const [from, paths] of known) {
              for (const [path, id] of await store.holds(from, paths)) {
                expected.set(path, id);
              }
            }
            const held =
              startOf === undefined
                ? undefined
                : await store.holds(
                    startOf,
                    changed.map((one) => one.path),
                  );
            for (const { path } of changed) {
              const was = byTool?.has(path) === true ? byTool.get(path) : expected.get(path);
              if (held === undefined || held.get(path) !== was) {
                running.foreign[at]?.add(path);
              }
            }
          } catch {
            // What cannot be looked up is not taken back.
            for (const { path } of changed) {
              running.foreign[at]?.add(path);
            }
          }
          // Looked at now: a tool that writes such a file later puts a new
          // one in its place, which no longer tells where it came from.
          const [from, to] = [before?.[at], end[at]];
          if (from !== undefined && to !== undefined && changed.length > 0) {
            const unseen = await store.unseen(from, to).catch(() => changed.map((one) => one.path));
            for (const path of unseen) {
              running.unseen[at]?.add(path);
            }
          }
          for (const { path } of changed) {
            if (
              others !== undefined &&
              (others.unknown || others.paths.has(writeKey(join(root, path))))
            ) {
              running.foreign[at]?.add(path);
            }
            running.paths[at]?.add(path);
            running.uncertain[at]?.add(path);
            // The command may have written it: what a tool left there counts
            // no longer, and what the path holds is what this snapshot holds.
            running.lastId[at]?.delete(path);
            const ended = end[at];
            if (ended !== undefined) {
              running.byCommand[at]?.set(path, ended);
            }
          }
        }
      }
    }
  }

  async canKeep(real: string, content?: Uint8Array): Promise<boolean> {
    const running = this.#running;
    const found = this.#locate(real);
    if (running === undefined || found === undefined) {
      return false;
    }
    const before = await this.#before(running);
    if (running.mode === 'memory') {
      return this.#memory.canKeep(real, content);
    }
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

  writing(real: string): () => void {
    const span = this.#writes?.writing(this, [real]);
    return () => span?.end();
  }

  /** The turn that runs: a change worked out in it is of it, and of no later one. */
  mark(): unknown {
    return this.#running?.mode === 'memory' ? this.#memory.mark() : this.#running;
  }

  /**
   * Whether a file is the agent's own work and can be lost: one of its tools
   * made it in an earlier turn, it holds what they left, and taking this turn
   * back brings it back. A file made in this turn does not come back so.
   */
  async isOwn(real: string): Promise<boolean> {
    const left = this.#own.get(real);
    const found = this.#locate(real);
    if (left === undefined || found === undefined || this.#running === undefined) {
      return false;
    }
    const before = (await this.#before(this.#running))?.[found.at];
    const store = this.#folders[found.at]?.store;
    if (before === undefined || store === undefined) {
      return false;
    }
    try {
      const bytes = await readFile(real);
      const held = await store.holds(before, [found.path]);
      return hashOf(bytes) === left && held.get(found.path) === store.idOf(bytes);
    } catch {
      return false;
    }
  }

  /** Follows a file from the tool that made it, for as long as only tools of this conversation change it. */
  #follow({
    real,
    before,
    hashBefore,
    hashAfter,
    takesBack,
  }: Parameters<ChangeRecorder['made']>[0]): void {
    const goesOn =
      before === undefined ? takesBack === undefined : this.#own.get(real) === hashBefore;
    if (goesOn && hashAfter !== undefined) {
      this.#own.set(real, hashAfter);
    } else {
      this.#own.delete(real);
    }
  }

  made(change: Parameters<ChangeRecorder['made']>[0]): void {
    this.#follow(change);
    if (this.#running?.mode === 'memory') {
      this.#memory.made(change);
      return;
    }
    const running = this.#running;
    const found = this.#locate(change.real);
    if (running === undefined || change.mark !== running || found === undefined) {
      return;
    }
    const { at, path } = found;
    const store = this.#folders[at]?.store;
    const last = running.lastId[at];
    const idOf = (bytes: Uint8Array | undefined): string | undefined =>
      bytes === undefined ? undefined : store?.idOf(bytes);
    const id = idOf(change.before);
    if (last?.has(path) !== true) {
      // The first change of a tool since the turn last knew of the path:
      // what it found is held against that once the turn has ended.
      running.found.push({ at, path, known: running.byCommand[at]?.get(path), id });
    } else if (last.get(path) !== id) {
      // Each change of a tool starts from what the one before it left. When
      // it does not, something else changed the file in between.
      running.foreign[at]?.add(path);
    }
    last?.set(path, idOf(change.after));
    running.paths[at]?.add(path);
    if (change.takesBack !== undefined) {
      running.tookBack.add(change.takesBack);
    }
  }

  /** Keeps what the files hold now, unless this turn did before: what is saved later is then seen. */
  async hold(): Promise<void> {
    if (this.#running !== undefined) {
      await this.#before(this.#running);
    }
  }

  /** Waits for the work after the turns that ended. */
  async #keptOf(turn: string): Promise<KeptTurn | undefined> {
    await this.#settling;
    return this.#kept.get(turn);
  }

  #filesOf(kept: KeptTurn): KeptReply['files'] {
    return this.#folders.flatMap(({ folder }, at) =>
      [...(kept.paths[at] ?? [])].map((path) => ({
        folder,
        path,
        ...(kept.uncertain[at]?.has(path) === true ? { uncertain: true as const } : {}),
      })),
    );
  }

  async files(turn: string): Promise<KeptReply['files']> {
    const kept = await this.#keptOf(turn);
    return kept === undefined ? this.#memory.files(turn) : this.#filesOf(kept);
  }

  /**
   * What the files of a turn that ended held before it and when it had ended,
   * up to the most files one review names. What a snapshot left out, or holds
   * as no plain file, is unavailable, and never taken for absent.
   *
   * @param only The one file that is asked for. Every file, when left out.
   */
  async sides(turn: string, only?: FileName): Promise<TurnSides | undefined> {
    const kept = await this.#keptOf(turn);
    if (kept === undefined) {
      return this.#memory.sides(turn, only);
    }
    const files: KeptSides[] = [];
    const room = { bytes: MAX_REVIEW_BYTES };
    let more = 0;
    for (const [at, { folder, store }] of this.#folders.entries()) {
      const all = [...(kept.paths[at] ?? [])]
        .filter((path) => only === undefined || nameOf({ folder, path }) === nameOf(only))
        .sort();
      const paths = all.slice(0, Math.max(0, MAX_REVIEW_FILES - files.length));
      more += all.length - paths.length;
      const [before, after] = [kept.before[at], kept.after[at]];
      if (paths.length === 0 || before === undefined || after === undefined) {
        continue;
      }
      const was = await this.#sidesAt(store, before, paths, room);
      const became = await this.#sidesAt(store, after, paths, room);
      for (const path of paths) {
        const unknown = { state: 'unavailable', why: NOT_KEPT_BEFORE } as const;
        files.push({
          folder,
          path,
          before: was.get(path) ?? unknown,
          after: became.get(path) ?? unknown,
        });
      }
    }
    return { files, more };
  }

  /** What a snapshot holds at some paths, read while there is room for it. */
  async #sidesAt(
    store: SnapshotFolder['store'],
    snapshot: Snapshot,
    paths: readonly string[],
    room: { bytes: number },
  ): Promise<ReadonlyMap<string, KeptSide>> {
    const sides = new Map<string, KeptSide>();
    const wanted = new Map<string, string>();
    const no = (path: string, why: string): void => {
      sides.set(path, { state: 'unavailable', why });
    };
    for (const [path, entry] of await store.entriesAt(snapshot, paths)) {
      if (path.includes('\ufffd')) {
        no(path, NAME_NOT_READ);
      } else if (isLeftOut(path, snapshot.leftOut)) {
        no(path, LEFT_OUT);
      } else if (entry.kind === 'absent') {
        sides.set(path, { state: 'absent' });
      } else if (entry.kind === 'other') {
        no(path, NOT_A_FILE);
      } else if (entry.size > MAX_REVIEW_FILE_BYTES) {
        no(path, TOO_LARGE_TO_SHOW);
      } else if (entry.size > room.bytes) {
        no(path, PAST_WHAT_IS_SHOWN);
      } else {
        room.bytes -= entry.size;
        wanted.set(path, entry.id);
      }
    }
    const contents = await store.contentsOf([...wanted.values()]);
    for (const [path, id] of wanted) {
      const bytes = contents.get(id);
      if (bytes === undefined) {
        no(path, NOT_KEPT_BEFORE);
      } else {
        sides.set(path, { state: 'file', bytes });
      }
    }
    return sides;
  }

  /** The latest first, without the turn that runs. */
  async replies(): Promise<readonly KeptReply[]> {
    await this.#settling;
    const kept: KeptReply[] = [
      ...[...this.#kept.values()].map((one) => ({
        turn: one.turn,
        number: one.number,
        said: one.said,
        files: this.#filesOf(one),
        tookBack: [...one.tookBack],
      })),
      ...this.#memory.replies(),
    ];
    const known = new Set(kept.map(({ turn }) => turn));
    return [
      ...kept.map((one) => {
        const gap = this.#gaps.get(one.turn)?.gap;
        return gap === undefined ? one : { ...one, gap };
      }),
      // Also a reply of which nothing is kept: silence would say that it changed nothing.
      ...[...this.#gaps.values()]
        .filter(({ turn }) => !known.has(turn) && turn !== this.#running?.turn)
        .map((one) => ({ ...one, files: [], tookBack: [] })),
    ].sort((one, other) => other.number - one.number);
  }

  /**
   * Whether the turn that runs could give back what a path holds now, were
   * it changed: the path must hold what the turn last knew of it, by its last
   * tool, or the snapshot from before. A path that a command of this turn
   * changed cannot be: the person may have saved it while the command ran,
   * and no snapshot tells the two apart. A later turn can give it back. The
   * names the snapshot gives are looked up once, for all paths asked.
   */
  async #canGiveBack(
    running: RunningTurn,
    at: number,
    paths: readonly string[],
  ): Promise<(path: string, holds: Uint8Array | undefined) => boolean> {
    const store = this.#folders[at]?.store;
    const before = (await running.before)?.[at];
    const held = new Map<string, string | undefined>();
    if (store !== undefined && before !== undefined) {
      for (const [path, id] of await store.holds(before, paths)) {
        held.set(path, id);
      }
    }
    return (path, holds) => {
      if (
        store === undefined ||
        before === undefined ||
        running.foreign[at]?.has(path) === true ||
        isLeftOut(path, before.leftOut)
      ) {
        return false;
      }
      const touched = running.paths[at]?.has(path) === true;
      if (!touched && running.paths.reduce((sum, one) => sum + one.size, 0) >= MAX_UNDONE_FILES) {
        return false;
      }
      const last = running.lastId[at];
      if (running.byCommand[at]?.has(path) === true && last?.has(path) !== true) {
        return false;
      }
      const id = holds === undefined ? undefined : store.idOf(holds);
      return (last?.has(path) === true ? last.get(path) : held.get(path)) === id;
    };
  }

  /**
   * Takes the changes of earlier turns back, inside the turn that runs, the
   * latest first and path by path, by the rule of the store: a path is
   * written or removed only when the disk shows what its turn left there.
   * It must also be known that the turn that runs can give back what the
   * path holds now. Every other path is left as it is and named with the
   * reason.
   *
   * @returns As `TurnChanges.takeBack` does.
   */
  async takeBack(asked: TakeBack): Promise<readonly UndoneFile[] | undefined> {
    const running = this.#running;
    if (running === undefined) {
      return undefined;
    }
    // Decides how the changes made here are kept, before any is made.
    await this.#before(running);
    return alone(async () => {
      const done: UndoneFile[] = [];
      const turns = (await this.replies()).filter(({ turn }) => asked.turns.includes(turn));
      for (const reply of turns) {
        if (this.#running !== running) {
          break;
        }
        const kept = this.#kept.get(reply.turn);
        if (kept !== undefined) {
          await this.#takeKept(running, kept, asked, done);
          continue;
        }
        // Which paths it writes is not known here.
        const span = this.#writes?.writing(this);
        try {
          await this.#memory.takeTurn(reply, asked, this.#recorder(running), this.mark(), done);
        } finally {
          span?.end();
        }
      }
      return done;
    });
  }

  /** What a change of the turn that runs is told to, when it takes back one kept in memory. */
  #recorder(running: RunningTurn): ChangeRecorder {
    return {
      mark: () => this.mark(),
      canKeep: async (real, holds) => {
        if (!(await this.canKeep(real, holds))) {
          return false;
        }
        const found = this.#locate(real);
        return (
          running.mode === 'memory' ||
          (found !== undefined &&
            (await this.#canGiveBack(running, found.at, [found.path]))(found.path, holds))
        );
      },
      made: (change) => {
        this.made(change);
      },
    };
  }

  async #takeKept(
    running: RunningTurn,
    kept: KeptTurn,
    asked: TakeBack,
    done: UndoneFile[],
  ): Promise<void> {
    const mark = this.mark();
    for (const [at, { root, folder, store }] of this.#folders.entries()) {
      const paths = [...(kept.paths[at] ?? [])].filter(
        (path) => asked.wanted?.({ folder, path }) !== false,
      );
      const meant = new Set(paths);
      const [before, after] = [kept.before[at], kept.after[at]];
      if (before === undefined || after === undefined || paths.length === 0) {
        continue;
      }
      /** What was done to a path, whatever failed after it. */
      const made = new Map<string, UndoneFile['state']>();
      let results: readonly RestoredPath[];
      // Other conversations learn by it which paths this may write now.
      const span = this.#writes?.writing(
        this,
        paths.map((path) => join(root, path)),
      );
      try {
        const canGiveBack = await this.#canGiveBack(running, at, paths);
        const hooks: RestoreHooks = {
          before: (path, holds) => {
            const stopped = asked.stop?.();
            if (stopped !== undefined) {
              return stopped;
            }
            if (!asSeen(asked, { folder, path }, holds === undefined ? undefined : hashOf(holds))) {
              return CHANGED_WHILE_ASKED;
            }
            // Asked last, so that the person is only ever asked about a file
            // that would be taken back on their word. A file that is gone holds
            // nothing that could be lost.
            if (
              holds !== undefined &&
              kept.uncertain[at]?.has(path) === true &&
              asked.allowed?.({ folder, path }) !== true
            ) {
              return UNCERTAIN;
            }
            const real = join(root, path);
            const keeps =
              running.mode === 'memory'
                ? this.#memory.canKeep(real, holds)
                : canGiveBack(path, holds);
            return keeps ? undefined : NOT_KEPT_NOW;
          },
          done: (path, held, holds) => {
            const real = join(root, path);
            made.set(path, holds === undefined ? 'removed' : 'restored');
            // What the conversation was shown of the file holds no longer.
            this.#ledger.forget(real);
            this.made({
              real,
              folder,
              path,
              before: held,
              after: holds,
              hashBefore: held === undefined ? undefined : hashOf(held),
              hashAfter: holds === undefined ? undefined : hashOf(holds),
              mark,
              takesBack: kept.number,
            });
            noteBack(asked, { folder, path }, holds === undefined ? undefined : hashOf(holds));
          },
        };
        results = await store.restore(
          before,
          after,
          (path) =>
            !meant.has(path)
              ? NOT_ASKED
              : kept.unseen[at]?.has(path) === true
                ? NOT_SEEN_BEFORE
                : kept.foreign[at]?.has(path) === true
                  ? CHANGED_DURING
                  : undefined,
          hooks,
        );
        // On the word of the person, also what something else left there is
        // replaced: held against what is there now, by the same rules.
        const anyway = new Set(
          results
            .filter(({ why }) => why === CHANGED_SINCE || why === CHANGED_DURING)
            .map(({ path }) => path)
            .filter((path) => meant.has(path) && asked.allowed?.({ folder, path }) === true),
        );
        if (anyway.size > 0) {
          const now = await store.take();
          const again = await store.restore(
            before,
            now,
            (path) => (anyway.has(path) ? undefined : NOT_ASKED),
            hooks,
          );
          results = [...results, ...again.filter(({ path }) => anyway.has(path))];
        }
      } catch {
        results = [];
      } finally {
        span?.end();
      }
      const told = new Map(results.map((one) => [one.path, one]));
      for (const path of paths) {
        const state = made.get(path) ?? 'left';
        done.push({
          folder,
          path,
          state,
          ...(state === 'left' ? { why: told.get(path)?.why ?? FAILED } : {}),
        });
      }
    }
  }
}
