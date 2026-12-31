import { execFile } from 'node:child_process';
import { quietPipes } from './childPipes.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { putInPlace } from './editTools.js';

// Snapshots of a folder, so that what a turn changed in it can be found
// and put back, whoever made the change: a tool that edits, or a command.
//
// The git program is the storage engine, with a store of its own outside
// the folder. The folder's own repository, when it has one, is never read
// or written: not its commits, its index, its configuration or its hooks.
// A snapshot is a tree of the store, together with a list of what was left
// out of it: what the folder ignores, a new file above a fixed size, a
// repository inside the folder, and a folder that is a link.
//
// Taking a change back is held to one rule: a path is written or removed
// only when the disk shows, directly before that path is touched, exactly
// what the change left there. Each path is looked at by itself: what was
// seen of one is never carried over the work on another. Anything else is left as it is and named. So nothing the person
// did since is overwritten, and nothing is removed that the snapshot from
// before could not see.
//
// Known limits: a folder that was empty is not kept, so a folder the
// change made stays behind empty; links are never put back or removed.
//
// What is kept is let go again. Each engine holds the snapshots it took
// with a reference of its own in the store, and nothing else holds them:
// they are not kept over a restart of the engine. A reference is let go
// when its engine has ended, or when it took no snapshot for a stated
// time. Then the git program removes what no reference and no current
// file needs, once it is older than a short grace. So a file removed from
// the folder, a secret among them, leaves the store soon after the last
// engine that saw it has ended. A store whose folder was not opened for
// the same stated time is removed whole.

export const SNAPSHOT_LIMITS = {
  /** A new file larger than this is left out of snapshots. */
  maxNewFileBytes: 2 * 1024 * 1024,
  /** The most time one call of the git program may take. */
  gitTimeoutMs: 120_000,
  /** The most a call of the git program may write to its output. */
  maxOutputBytes: 256 * 1024 * 1024,
} as const;

/** How long what is kept is kept. */
export const SNAPSHOT_KEEPING = {
  /**
   * An engine that took no snapshot for this long lets go of its
   * snapshots, and a store not used for this long is removed.
   */
  idleMs: 30 * 24 * 60 * 60 * 1000,
  /**
   * What nothing holds is removed once it is older than this: another
   * engine may be about to hold it.
   */
  graceMs: 24 * 60 * 60 * 1000,
  /** When the store is first tidied after it is opened: not in the way of the first snapshot. */
  firstTidyMs: 60_000,
  /** How often an open store is tidied again. */
  tidyEveryMs: 24 * 60 * 60 * 1000,
} as const;

/**
 * Where the references that hold snapshots are, from the folder of the
 * git program's own files: a folder for each engine, and in it a file for
 * each snapshot it holds. The git program reads such a file as a
 * reference; writing it here costs no call of the program.
 */
const HELD = join('refs', 'icode', 'held');

/**
 * The name this engine holds its snapshots under: the machine, as a hash
 * of its name, the number of the process, and a random part. Only an
 * engine on the same machine can be found to have ended. When the name of
 * the machine changes, what its earlier engines held counts as another
 * machine's, and is kept for the stated idle time.
 */
const MACHINE = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
const HOLDER = `${MACHINE}-${String(process.pid)}-${randomBytes(4).toString('hex')}`;

/** Whether a process with this number runs. One that runs as another user counts. */
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === 'EPERM';
  }
}

/**
 * Whether the engine of a holder name may still need its snapshots. This
 * engine always does. Another one does when it was heard of within the
 * stated time, and runs or is on another machine. A name of another form
 * is nobody's.
 */
function stillHeld(name: string, lastMs: number, now: number): boolean {
  if (name === HOLDER) {
    return true;
  }
  const found = /^([0-9a-f]{12})-(\d+)-[0-9a-f]{8}$/.exec(name);
  if (found === null || now - lastMs > SNAPSHOT_KEEPING.idleMs) {
    return false;
  }
  return found[1] !== MACHINE || runs(Number(found[2]));
}

/** The oldest version of the git program that keeps the person's settings out when told to. */
const MIN_GIT: readonly [number, number] = [2, 32];

/** One snapshot: the name of its tree, and what was left out of it. */
export interface Snapshot {
  readonly id: string;
  /** New files left out for their size. Paths from the folder, with forward slashes. */
  readonly tooLarge: readonly string[];
  /**
   * Everything left out: files and folders, without a slash at the end.
   * What lies in a folder named here is left out with it.
   */
  readonly leftOut: readonly string[];
  /**
   * What the disk calls the files and folders left out, whatever their
   * names. The store has no copy of them, so one that only got another name
   * since must be known again and never be removed or written over.
   */
  readonly leftOutOnDisk?: ReadonlySet<string>;
  /** When it was begun, in milliseconds since 1970. */
  readonly takenAt?: number;
}

/** What a snapshot holds at exactly one path. */
export type SnapshotEntry =
  | { readonly kind: 'file'; readonly id: string; readonly size: number }
  | { readonly kind: 'absent' }
  /** A link, a folder, or a module of another repository. */
  | { readonly kind: 'other' };

/** How many files are looked at on the disk at the same time. */
const AT_ONCE = 64;

/** The most characters of paths given to one call of the git program. */
const MAX_PATHS_CHARS = 16 * 1024;

/** What became of one path between two snapshots. */
export interface ChangedPath {
  /** The path from the folder, with forward slashes. */
  readonly path: string;
  /** `added`: only the later snapshot has it. `removed`: only the earlier. */
  readonly kind: 'added' | 'modified' | 'removed';
}

/** What became of one path when the change between two snapshots was taken back. */
export interface RestoredPath {
  readonly path: string;
  /** Put back to what it held, taken away because it was new, or left as it is. */
  readonly state: 'restored' | 'removed' | 'left';
  /** Why it was left, in words for the person. */
  readonly why?: string;
}

/** What takes part while a change is taken back, path by path. Neither may ask this store for anything. */
export interface RestoreHooks {
  /**
   * Asked directly before a path is touched, with what it holds now, or
   * nothing for a file that is made again: why it is left after all, or nothing.
   */
  before?(path: string, holds: Uint8Array | undefined): string | undefined;
  /** Told directly after a path was touched: what it held, and what it holds now. */
  done?(path: string, held: Uint8Array | undefined, holds: Uint8Array | undefined): void;
}

const CHANGED_SINCE = 'it was changed since';
/** Said of a path that needs nothing: it was taken back before, or by the person. */
export const ALREADY_BACK = 'it already is as it was before';
export const NOT_SEEN_BEFORE = 'it was not part of what was kept from before';
export const NOT_A_FILE = 'it is a link or not a plain file';
export const IN_THE_WAY = 'a link or a file stands where a folder was';
const OTHER_REPOSITORY = 'it lies in another repository';
const NAME_NOT_READ = 'its name cannot be read';
const NOT_PUT_BACK = 'it could not be put back for now';
const NOT_REMOVED = 'it could not be removed for now';
/** What putting a file in place says when the file was no longer what it had been. */
const CHANGED_MEANWHILE = 'it was changed by something else in the meantime';

const isId = (value: string): boolean => /^[0-9a-f]{40,64}$/.test(value);
const isPlainFile = (mode: string): boolean => mode === '100644' || mode === '100755';

/** The texts of an output of the git program that ends each with a zero byte. */
function listed(output: Buffer): string[] {
  return output
    .toString('utf8')
    .split('\0')
    .filter((one) => one !== '');
}

/**
 * Whether a path is one of those left out, or lies in one. Letters are
 * compared without their case: on a disk that takes two cases for one
 * name, more is left alone that way, and never less.
 */
export function isLeftOut(path: string, leftOut: readonly string[]): boolean {
  const lower = path.toLowerCase();
  return leftOut.some((entry) => {
    const one = entry.toLowerCase();
    return lower === one || lower.startsWith(`${one}/`);
  });
}

interface RawChange extends ChangedPath {
  readonly beforeMode: string;
  readonly afterMode: string;
  readonly beforeId: string;
  readonly afterId: string;
}

/** The names of the contents that no longer are where the earlier snapshot has them. */
function goneIds(changes: readonly RawChange[]): ReadonlySet<string> {
  return new Set(changes.flatMap((one) => (one.kind === 'added' ? [] : [one.beforeId])));
}

/**
 * Whether a place lies in a folder, or is the folder, as the disk resolves
 * both. The place need not be there yet: what is there of the way to it is
 * resolved, and the rest is taken as written.
 */
export async function liesIn(folder: string, place: string): Promise<boolean> {
  let there = place;
  const rest: string[] = [];
  let real: string | undefined;
  while (real === undefined) {
    try {
      real = await realpath(there);
    } catch {
      const up = dirname(there);
      if (up === there) {
        // Nothing of the way is there: nothing can be said, so nothing is made.
        return true;
      }
      rest.unshift(relative(up, there));
      there = up;
    }
  }
  const between = relative(await realpath(folder), join(real, ...rest));
  const outside = between === '..' || between.startsWith(`..${sep}`) || isAbsolute(between);
  return between === '' || !outside;
}

/** The stores that are open, each once for its place: a store has one index. */
const opened = new Map<string, SnapshotStore>();

export class SnapshotStore {
  readonly #git: string;
  readonly #store: string;
  readonly #folder: string;
  readonly #maxNewFileBytes: number;
  #format: 'sha1' | 'sha256' = 'sha1';
  /** One call at a time. */
  #last: Promise<unknown> = Promise.resolve();

  private constructor(git: string, store: string, folder: string, maxNewFileBytes: number) {
    this.#git = git;
    this.#store = store;
    this.#folder = folder;
    this.#maxNewFileBytes = maxNewFileBytes;
  }

  /**
   * Opens the store for a folder, and makes it when it is not there yet.
   * A store that is open already is given again, whatever else is asked.
   *
   * @param store A folder of iCode's own, outside `folder`, as a whole path.
   * @param folder The folder snapshots are taken of, as a whole path.
   * @returns Nothing when the git program could not be started or is too
   *   old: there are then no snapshots.
   * @throws Error when the store lies in the folder, or cannot be made.
   */
  static async open(
    store: string,
    folder: string,
    options: { readonly git?: string; readonly maxNewFileBytes?: number } = {},
  ): Promise<SnapshotStore | undefined> {
    if (!isAbsolute(store) || !isAbsolute(folder)) {
      throw new Error('a snapshot store and its folder are whole paths');
    }
    // Looked at before anything is made: nothing of a store is ever put into the folder.
    if (await liesIn(folder, store)) {
      throw new Error('a snapshot store lies outside the folder it keeps');
    }
    // Only this user may read what is kept: it is a copy of the folder.
    await mkdir(store, { recursive: true, mode: 0o700 });
    const [realStore, realFolder] = [await realpath(store), await realpath(folder)];
    if (await liesIn(realFolder, realStore)) {
      throw new Error('a snapshot store lies outside the folder it keeps');
    }
    const known = opened.get(realStore);
    if (known !== undefined) {
      return known;
    }
    const made = new SnapshotStore(
      options.git ?? 'git',
      realStore,
      realFolder,
      options.maxNewFileBytes ?? SNAPSHOT_LIMITS.maxNewFileBytes,
    );
    let version: string;
    try {
      version = (await made.#run(['--version'])).toString('utf8');
    } catch {
      return undefined;
    }
    const found = /git version (\d+)\.(\d+)/.exec(version);
    const [major, minor] = [Number(found?.[1]), Number(found?.[2])];
    if (!(major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]))) {
      return undefined;
    }
    // The settings of the person and of the machine are not read: this file is empty.
    await writeFile(join(realStore, 'config'), '');
    await made.#run(['init', '-q']);
    // The way this store names content, so that a name can be worked out here.
    const format = (await made.#run(['rev-parse', '--show-object-format'])).toString('utf8').trim();
    made.#format = format === 'sha256' ? 'sha256' : 'sha1';
    // Every file is kept byte for byte, whatever the folder says of line
    // ends, filters or encodings. What is written here goes before what
    // the folder's own files of attributes say.
    await mkdir(join(realStore, 'git', 'info'), { recursive: true });
    await writeFile(
      join(realStore, 'git', 'info', 'attributes'),
      '* -text -eol -filter -ident -working-tree-encoding\n',
    );
    if (process.platform !== 'win32') {
      // A folder that was there already keeps its permissions, so they are set here.
      await chmod(realStore, 0o700);
    }
    await made.#used();
    opened.set(realStore, made);
    const tidy = (): void => {
      made.tidy().catch(() => undefined);
    };
    setTimeout(tidy, SNAPSHOT_KEEPING.firstTidyMs).unref();
    setInterval(tidy, SNAPSHOT_KEEPING.tidyEveryMs).unref();
    return made;
  }

  /** Marks the store as used now. */
  async #used(): Promise<void> {
    const mark = join(this.#store, 'used');
    const now = new Date();
    try {
      await utimes(mark, now, now);
    } catch {
      await writeFile(mark, '');
    }
  }

  /**
   * Lets go of the snapshots of engines that have ended or took none for
   * the stated time, and removes what nothing holds any more once it is
   * older than the grace. Snapshots this engine took are kept.
   */
  tidy(now: number = Date.now()): Promise<void> {
    return this.#alone(async () => {
      const held = join(this.#store, 'git', HELD);
      // This engine runs: other engines are told so, and do not take the
      // store for unused, even when it took no snapshot for long.
      await this.#used();
      const mine = join(held, HOLDER);
      const stamp = new Date();
      await utimes(mine, stamp, stamp).catch(() => undefined);
      let holders: string[] = [];
      try {
        holders = await readdir(held);
      } catch {
        // Nothing is held.
      }
      const kept: string[] = [];
      for (const name of holders) {
        const path = join(held, name);
        try {
          // A folder takes the time of the last file made in it.
          if (stillHeld(name, (await lstat(path)).mtimeMs, now)) {
            kept.push(path);
          } else {
            await rm(path, { recursive: true, force: true });
          }
        } catch {
          // Let go meanwhile by another engine.
        }
      }
      // A reference that names nothing the store has would stop the
      // removal below: it holds nothing, and goes.
      const refs: { path: string; id: string }[] = [];
      for (const folder of kept) {
        let files: string[];
        try {
          files = await readdir(folder);
        } catch {
          continue;
        }
        for (const file of files) {
          const path = join(folder, file);
          const id = await readFile(path, 'utf8').then(
            (text) => text.trim(),
            () => '',
          );
          refs.push({ path, id });
        }
      }
      const answers =
        refs.length === 0
          ? []
          : (
              await this.#run(
                ['cat-file', '--batch-check=%(objectname)'],
                refs.map(({ id }) => `${isId(id) ? id : 'none'}\n`).join(''),
              )
            )
              .toString('utf8')
              .split('\n');
      for (const [at, { path, id }] of refs.entries()) {
        if (!isId(id) || answers[at] !== id) {
          await rm(path, { force: true });
        }
      }
      await this.#run([
        'prune',
        `--expire=${new Date(now - SNAPSHOT_KEEPING.graceMs).toISOString()}`,
      ]);
    });
  }

  /**
   * When each file was made that a restore removed or made again. On Windows
   * a new file that soon takes the name of a removed one takes its time too,
   * and is not old.
   */
  readonly #restored = new Map<string, number>();

  /** Runs the git program on the store, and gives what it wrote. */
  #run(args: readonly string[], input?: string, alsoFine?: number): Promise<Buffer> {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      // Nothing of a git that runs around this process reaches the store.
      if (value !== undefined && !/^GIT_/i.test(name)) {
        env[name] = value;
      }
    }
    Object.assign(env, {
      GIT_DIR: join(this.#store, 'git'),
      GIT_WORK_TREE: this.#folder,
      GIT_CONFIG_GLOBAL: join(this.#store, 'config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    });
    const fixed = [
      ['core.autocrlf', 'false'],
      ['core.safecrlf', 'false'],
      ['core.fsmonitor', 'false'],
      ['core.hooksPath', join(this.#store, 'no-hooks')],
      ['core.attributesFile', join(this.#store, 'config')],
      ['core.excludesFile', join(this.#store, 'config')],
      ['core.quotePath', 'false'],
      ['core.longpaths', 'true'],
      ['gc.auto', '0'],
      // A log of a reference would hold what the reference let go.
      ['core.logAllRefUpdates', 'false'],
      ['advice.addEmbeddedRepo', 'false'],
    ].flatMap(([name, value]) => ['-c', `${name ?? ''}=${value ?? ''}`]);
    return new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        this.#git,
        [...fixed, ...args],
        {
          // Never the folder: on Windows a program is looked for where the call is made.
          cwd: this.#store,
          env,
          encoding: 'buffer',
          maxBuffer: SNAPSHOT_LIMITS.maxOutputBytes,
          timeout: SNAPSHOT_LIMITS.gitTimeoutMs,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error && (alsoFine === undefined || error.code !== alsoFine)) {
            // What the program wrote can name paths: it is not passed on.
            reject(new Error('the snapshot store could not do its work'));
          } else {
            resolve(stdout);
          }
        },
      );
      quietPipes(child);
      child.stdin?.end(input ?? '');
    });
  }

  /** One piece of work at a time, in the order asked. */
  #alone<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.#last.then(work, work);
    this.#last = mine.then(
      () => undefined,
      () => undefined,
    );
    return mine;
  }

  /**
   * Why nothing may be written or removed at a path, by what stands on the
   * way to it, or nothing: every folder on the way is a real folder, and
   * none of them is a repository of its own. A folder that is not there is
   * no hindrance.
   */
  async #wayTo(path: string, seen: Map<string, string | undefined>): Promise<string | undefined> {
    const names = path.split('/').slice(0, -1);
    let way = '';
    for (const name of names) {
      way = way === '' ? name : `${way}/${name}`;
      if (!seen.has(way)) {
        let why: string | undefined;
        try {
          const found = await lstat(join(this.#folder, way));
          if (!found.isDirectory()) {
            // A link to a folder counts as one: it can lead out of the folder.
            why = IN_THE_WAY;
          } else if (await this.#exists(join(this.#folder, way, '.git'))) {
            why = OTHER_REPOSITORY;
          }
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code !== 'ENOENT') {
            why = IN_THE_WAY;
          }
        }
        seen.set(way, why);
      }
      const why = seen.get(way);
      if (why !== undefined) {
        return why;
      }
    }
    return undefined;
  }

  /**
   * What the disk calls a file or a folder: it stays the same when the name
   * changes. The time it was made is part of it, since a disk can give the
   * number of a removed file to a new one. On Windows the number alone says
   * it: no two files share one there, while a file that takes a name that
   * was free for a moment also takes the time of the file before it.
   */
  async #onDisk(path: string): Promise<string | undefined> {
    try {
      const { dev, ino, birthtimeNs } = await lstat(join(this.#folder, path), { bigint: true });
      const made = process.platform === 'win32' ? '' : String(birthtimeNs);
      return `${String(dev)}:${String(ino)}:${made}`;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether what is at a changed path was there before a snapshot that has
   * no copy of it: it is, or lies in, something left out that has another
   * name now, or it was moved out of a folder left out whole. Of the last
   * only its age tells: a new path with a file made before the snapshot,
   * whose content is not one the change took from another path. An ordinary
   * file that was renamed and then changed can count too, and is then left.
   */
  async #wasLeftOut(
    { path, kind, afterId }: RawChange,
    before: Snapshot,
    gone: ReadonlySet<string>,
  ): Promise<boolean> {
    if (kind === 'removed') {
      return false;
    }
    if (kind === 'added' && before.takenAt !== undefined && !gone.has(afterId)) {
      try {
        // Nothing, or the start of 1970, where the disk does not keep it.
        const made = (await lstat(join(this.#folder, path))).birthtimeMs;
        if (made > 0 && made < before.takenAt && made !== this.#restored.get(path)) {
          return true;
        }
      } catch {
        // Gone: there is nothing to lose.
      }
    }
    const known = before.leftOutOnDisk;
    if (known === undefined || known.size === 0) {
      return false;
    }
    let way = '';
    for (const name of path.split('/')) {
      way = way === '' ? name : `${way}/${name}`;
      const one = await this.#onDisk(way);
      if (one !== undefined && known.has(one)) {
        return true;
      }
    }
    return false;
  }

  /**
   * The changed paths between two snapshots that hold, on the disk now,
   * what was there before the earlier one and is not in it.
   */
  unseen(before: Snapshot, after: Snapshot): Promise<readonly string[]> {
    return this.#alone(async () => {
      const changes = await this.#changed(before.id, after.id);
      const gone = goneIds(changes);
      const found: string[] = [];
      for (let at = 0; at < changes.length; at += AT_ONCE) {
        const some = changes.slice(at, at + AT_ONCE);
        const left = await Promise.all(some.map((one) => this.#wasLeftOut(one, before, gone)));
        found.push(...some.filter((_, index) => left[index]).map((one) => one.path));
      }
      return found;
    });
  }

  async #exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** Takes a snapshot of the folder as it is now. */
  take(): Promise<Snapshot> {
    return this.#alone(() => this.#take());
  }

  async #take(): Promise<Snapshot> {
    const takenAt = Date.now();
    // What the folder ignores, with a folder that is ignored whole named once.
    const ignored = listed(
      await this.#run([
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--directory',
        '-z',
      ]),
    ).map((path) => (path.endsWith('/') ? path.slice(0, -1) : path));
    // What is new since the last snapshot.
    const fresh = listed(await this.#run(['ls-files', '--others', '--exclude-standard', '-z']));
    const tooLarge: string[] = [];
    const leftOut = new Set<string>();
    /** For each folder on the way to something new: the folder to leave out, when it is a link. */
    const links = new Map<string, string | undefined>();
    for (const path of fresh) {
      if (path.endsWith('/')) {
        // A repository inside the folder: what it holds is its own to keep.
        leftOut.add(path.slice(0, -1));
        continue;
      }
      // A folder that is a link can lead out of the folder: it is not followed.
      let way = '';
      let link: string | undefined;
      for (const name of path.split('/').slice(0, -1)) {
        way = way === '' ? name : `${way}/${name}`;
        if (!links.has(way)) {
          let isLink = false;
          try {
            isLink = (await lstat(join(this.#folder, way))).isSymbolicLink();
          } catch {
            // Gone meanwhile.
          }
          links.set(way, isLink ? way : undefined);
        }
        link = links.get(way);
        if (link !== undefined) {
          break;
        }
      }
      if (link !== undefined) {
        leftOut.add(link);
        continue;
      }
      try {
        const found = await lstat(join(this.#folder, path));
        if (found.isFile() && found.size > this.#maxNewFileBytes) {
          tooLarge.push(path);
          leftOut.add(path);
        }
      } catch {
        // Gone again meanwhile: there is nothing to take.
      }
    }
    const what = [':(top)', ...[...leftOut].map((path) => `:(top,exclude,literal)${path}`)];
    const add = (): Promise<Buffer> =>
      this.#run(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], what.join('\0'));
    try {
      await add();
    } catch (error) {
      // A call that was ended in its work can leave its lock behind, and
      // every later call would then fail. A lock older than any call may
      // run is nobody's any more.
      const lock = join(this.#store, 'git', 'index.lock');
      let stale = false;
      try {
        stale = Date.now() - (await stat(lock)).mtimeMs > SNAPSHOT_LIMITS.gitTimeoutMs;
      } catch {
        // No lock: it failed for another reason.
      }
      if (!stale) {
        throw error;
      }
      await unlink(lock);
      await add();
    }
    const id = (await this.#run(['write-tree'])).toString('utf8').trim();
    if (!isId(id)) {
      throw new Error('the snapshot store gave no snapshot');
    }
    // Held by this engine, so that tidying keeps it while the engine runs.
    // Written aside and renamed, so that a half written one is never read.
    const mine = join(this.#store, 'git', HELD, HOLDER);
    await mkdir(mine, { recursive: true });
    const aside = join(this.#store, 'git', `held-${randomBytes(6).toString('hex')}`);
    await writeFile(aside, `${id}\n`);
    await rename(aside, join(mine, id));
    await this.#used();
    const all = [...new Set([...ignored, ...leftOut])];
    const leftOutOnDisk = new Set<string>();
    // Some at a time: a folder can ignore many files one by one.
    for (let at = 0; at < all.length; at += AT_ONCE) {
      const some = await Promise.all(all.slice(at, at + AT_ONCE).map((path) => this.#onDisk(path)));
      for (const one of some) {
        if (one !== undefined) {
          leftOutOnDisk.add(one);
        }
      }
    }
    return { id, tooLarge, leftOut: all, leftOutOnDisk, takenAt };
  }

  /**
   * Whether a change made to a path from now on can be taken back to a
   * snapshot: the snapshot holds the path as a plain file, or the path is
   * new and the next snapshot will hold it. A path that was left out, that
   * the folder ignores, or that is reached through a link or lies in
   * another repository, cannot.
   */
  covers(before: Snapshot, path: string): Promise<boolean> {
    return this.#alone(async () => {
      if (
        !isId(before.id) ||
        path === '' ||
        /[\0\r\n\ufffd]/.test(path) ||
        isLeftOut(path, before.leftOut) ||
        (await this.#wayTo(path, new Map())) !== undefined
      ) {
        return false;
      }
      // "100644 blob <id>", a tab and the path, when the snapshot holds it.
      const held = listed(await this.#run(['ls-tree', '-z', before.id, '--', path]))[0];
      if (held !== undefined) {
        return isPlainFile(held.split(' ')[0] ?? '');
      }
      // New: the next snapshot holds it unless the folder ignores it.
      const ignored = await this.#run(
        ['check-ignore', '--no-index', '-z', '--stdin'],
        `${join(this.#folder, path)}\0`,
        1,
      );
      return ignored.length === 0;
    });
  }

  /**
   * The paths that differ between two snapshots, by what the later one did
   * to the earlier. What either snapshot left out is not among them.
   */
  changed(before: string, after: string): Promise<readonly ChangedPath[]> {
    return this.#alone(async () =>
      (await this.#changed(before, after)).map(({ path, kind }) => ({ path, kind })),
    );
  }

  async #changed(before: string, after: string): Promise<readonly RawChange[]> {
    if (!isId(before) || !isId(after)) {
      throw new Error('that is no snapshot');
    }
    const parts = listed(
      await this.#run([
        'diff-tree',
        '-r',
        '-z',
        '--no-renames',
        '--raw',
        '--no-abbrev',
        before,
        after,
      ]),
    );
    const changes: RawChange[] = [];
    for (let at = 0; at + 1 < parts.length; at += 2) {
      // ":100644 100644 <id> <id> M", then the path.
      const [beforeMode = '', afterMode = '', beforeId = '', afterId = '', status = ''] = (
        parts[at] ?? ''
      )
        .replace(/^:/, '')
        .split(' ');
      changes.push({
        path: parts[at + 1] ?? '',
        kind: status === 'A' ? 'added' : status === 'D' ? 'removed' : 'modified',
        beforeMode,
        afterMode,
        beforeId,
        afterId,
      });
    }
    return changes;
  }

  /** The name the store gives some content. */
  idOf(bytes: Uint8Array): string {
    return createHash(this.#format)
      .update(`blob ${String(bytes.length)}\0`)
      .update(bytes)
      .digest('hex');
  }

  /** What a path holds on the disk now, or nothing when no plain file is there or it cannot be read. */
  async #bytesAt(path: string): Promise<Buffer | undefined> {
    const real = join(this.#folder, path);
    try {
      return (await lstat(real)).isFile() ? await readFile(real) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The contents the store holds under some names. One it does not hold is left out. */
  async #contents(ids: readonly string[]): Promise<Map<string, Buffer>> {
    const wanted = [...new Set(ids)].filter(isId);
    const held = new Map<string, Buffer>();
    if (wanted.length === 0) {
      return held;
    }
    const out = await this.#run(['cat-file', '--batch'], wanted.map((id) => `${id}\n`).join(''));
    let at = 0;
    for (const id of wanted) {
      // "<name> blob <size>", a line end, the content and a line end; or "<name> missing".
      const lineEnd = out.indexOf(10, at);
      if (lineEnd < 0) {
        break;
      }
      const [name, kind, size] = out.subarray(at, lineEnd).toString('latin1').split(' ');
      at = lineEnd + 1;
      if (kind !== 'blob') {
        continue;
      }
      const length = Number(size);
      const body = out.subarray(at, at + length);
      // Whole, ended as it must be, and the content the name stands for:
      // anything else is not put into a file.
      if (
        name !== id ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        body.length !== length ||
        out[at + length] !== 10 ||
        this.idOf(body) !== id
      ) {
        throw new Error('the snapshot store gave content that is not whole');
      }
      held.set(id, Buffer.from(body));
      at += length + 1;
    }
    return held;
  }

  /**
   * What a snapshot holds at each of some paths, each looked up by its
   * exact name and never as a pattern.
   */
  entriesAt(
    snapshot: Snapshot,
    paths: readonly string[],
  ): Promise<ReadonlyMap<string, SnapshotEntry>> {
    return this.#alone(async () => {
      if (!isId(snapshot.id)) {
        throw new Error('that is no snapshot');
      }
      const found = new Map<string, SnapshotEntry>(
        paths.map((path) => [path, { kind: 'absent' } as const]),
      );
      // In parts, so that no call of the program is given too long a line.
      const parts: string[][] = [];
      let chars = 0;
      for (const path of found.keys()) {
        const last = parts.at(-1);
        if (last === undefined || chars + path.length > MAX_PATHS_CHARS) {
          parts.push([path]);
          chars = path.length;
        } else {
          last.push(path);
          chars += path.length;
        }
      }
      for (const part of parts) {
        const out = await this.#run([
          '--literal-pathspecs',
          'ls-tree',
          '-z',
          '-l',
          '--full-tree',
          snapshot.id,
          '--',
          ...part,
        ]);
        for (const entry of listed(out)) {
          // "100644 blob <name>    <size>", a tab and the path.
          const tab = entry.indexOf('\t');
          const path = entry.slice(tab + 1);
          if (tab < 0 || !found.has(path)) {
            continue;
          }
          const [mode = '', , id = '', size = ''] = entry.slice(0, tab).trim().split(/\s+/);
          const bytes = Number(size);
          found.set(
            path,
            isPlainFile(mode) && isId(id) && size !== '' && Number.isSafeInteger(bytes)
              ? { kind: 'file', id, size: bytes }
              : { kind: 'other' },
          );
        }
      }
      return found;
    });
  }

  /** The contents the store holds under some names. One it does not hold is left out. */
  contentsOf(ids: readonly string[]): Promise<ReadonlyMap<string, Buffer>> {
    return this.#alone(() => this.#contents(ids));
  }

  /**
   * What a snapshot holds at some paths: for each, the name of the content
   * of the plain file there, or nothing when it holds no plain file there.
   */
  holds(
    snapshot: Snapshot,
    paths: readonly string[],
  ): Promise<ReadonlyMap<string, string | undefined>> {
    return this.#alone(async () => {
      if (!isId(snapshot.id)) {
        throw new Error('that is no snapshot');
      }
      const held = new Map<string, string | undefined>(paths.map((path) => [path, undefined]));
      if (held.size === 0) {
        return held;
      }
      for (const entry of listed(await this.#run(['ls-tree', '-r', '-z', snapshot.id]))) {
        // "100644 blob <name>", a tab and the path.
        const tab = entry.indexOf('\t');
        const path = entry.slice(tab + 1);
        if (held.has(path)) {
          const [mode = '', , id = ''] = entry.slice(0, tab).split(' ');
          held.set(path, isPlainFile(mode) && isId(id) ? id : undefined);
        }
      }
      return held;
    });
  }

  /**
   * Takes back what happened between two snapshots: each path that differs
   * is put back to what the earlier one holds, or taken away when only the
   * later one has it. A path is touched only when the disk shows now what
   * the later snapshot holds of it. Whatever was changed since, or was
   * left out of the earlier snapshot, or is reached through a link or lies
   * in another repository, is left as it is and named.
   *
   * @param keep Asked for each path: why it must be left as it is, such as
   *   changes in the editor that are not saved, or nothing.
   * @param hooks What is asked before each path is touched, and told after.
   */
  restore(
    before: Snapshot,
    after: Snapshot,
    keep: (path: string) => string | undefined = () => undefined,
    hooks: RestoreHooks = {},
  ): Promise<readonly RestoredPath[]> {
    return this.#alone(async () => {
      const changes = await this.#changed(before.id, after.id);
      const done: RestoredPath[] = [];
      const leave = (path: string, why: string): void => {
        done.push({ path, state: 'left', why });
      };
      const ways = new Map<string, string | undefined>();
      const gone = goneIds(changes);
      const candidates: RawChange[] = [];
      for (const change of changes) {
        const { path } = change;
        const why = path.includes('\ufffd')
          ? NAME_NOT_READ
          : // What the earlier snapshot could not see may have been there all along.
            isLeftOut(path, before.leftOut)
            ? NOT_SEEN_BEFORE
            : (keep(path) ?? (await this.#wayTo(path, ways)));
        if (why !== undefined) {
          leave(path, why);
        } else if (
          (change.kind !== 'added' && !isPlainFile(change.beforeMode)) ||
          (change.kind !== 'removed' && !isPlainFile(change.afterMode))
        ) {
          leave(path, NOT_A_FILE);
        } else {
          candidates.push(change);
        }
      }
      // What to put back, read from the store before anything is touched.
      const contents = await this.#contents(
        candidates.filter((one) => one.kind !== 'added').map((one) => one.beforeId),
      );
      // One path at a time, each looked at directly before it is touched:
      // what the person saves while another path is worked on is seen.
      for (const change of candidates) {
        const { path } = change;
        const real = join(this.#folder, path);
        const bytes = contents.get(change.beforeId);
        const executable = change.beforeMode === '100755';
        // The way to the path is looked at anew, and never taken from what
        // was seen before another path was worked on.
        const way = (): Promise<string | undefined> => this.#wayTo(path, new Map());
        const blocked = await way();
        if (blocked !== undefined) {
          leave(path, blocked);
          continue;
        }
        if (change.kind === 'removed') {
          if (bytes === undefined) {
            leave(path, NOT_PUT_BACK);
            continue;
          }
          try {
            // Nothing may stand there now, in any case of its letters.
            if (await this.#exists(real)) {
              const there = await this.#bytesAt(path);
              const same = there !== undefined && this.idOf(there) === change.beforeId;
              leave(path, same ? ALREADY_BACK : CHANGED_SINCE);
              continue;
            }
            const refused = hooks.before?.(path, undefined);
            if (refused !== undefined) {
              leave(path, refused);
              continue;
            }
            await mkdir(dirname(real), { recursive: true });
            // Once more, now that every folder on the way is there.
            const now = await way();
            if (now !== undefined) {
              leave(path, now);
              continue;
            }
            // Made only when nothing is there: never written over what appeared meanwhile.
            await writeFile(real, bytes, { flag: 'wx', mode: executable ? 0o755 : 0o644 });
            done.push({ path, state: 'restored' });
            hooks.done?.(path, undefined, bytes);
            const made = await lstat(real).catch(() => undefined);
            if (made !== undefined) {
              this.#restored.set(path, made.birthtimeMs);
            }
          } catch (error) {
            const code = (error as { code?: unknown } | null)?.code;
            leave(path, code === 'EEXIST' ? CHANGED_SINCE : NOT_PUT_BACK);
          }
          continue;
        }
        const holds = await this.#bytesAt(path);
        const id = holds === undefined ? undefined : this.idOf(holds);
        if (holds === undefined || id !== change.afterId) {
          const back =
            change.kind === 'added' ? !(await this.#exists(real)) : id === change.beforeId;
          leave(path, back ? ALREADY_BACK : CHANGED_SINCE);
          continue;
        }
        if (await this.#wasLeftOut(change, before, gone)) {
          leave(path, NOT_SEEN_BEFORE);
          continue;
        }
        const refused = hooks.before?.(path, holds);
        if (refused !== undefined) {
          leave(path, refused);
          continue;
        }
        const still = async (): Promise<boolean> => {
          if ((await way()) !== undefined) {
            return false;
          }
          const now = await this.#bytesAt(path);
          return now !== undefined && this.idOf(now) === change.afterId;
        };
        if (change.kind === 'added') {
          if (!(await still())) {
            leave(path, CHANGED_SINCE);
            continue;
          }
          try {
            const { birthtimeMs } = await lstat(real);
            await unlink(real);
            this.#restored.set(path, birthtimeMs);
            done.push({ path, state: 'removed' });
            hooks.done?.(path, holds, undefined);
          } catch {
            leave(path, NOT_REMOVED);
          }
          continue;
        }
        if (bytes === undefined) {
          leave(path, NOT_PUT_BACK);
          continue;
        }
        let mode: number;
        try {
          mode = (await lstat(real)).mode & 0o777;
        } catch {
          leave(path, CHANGED_SINCE);
          continue;
        }
        const problem = await putInPlace(
          real,
          bytes,
          executable ? mode | 0o111 : mode & ~0o111,
          still,
          () => false,
        );
        if (problem === undefined) {
          done.push({ path, state: 'restored' });
          hooks.done?.(path, holds, bytes);
        } else {
          leave(path, problem === CHANGED_MEANWHILE ? CHANGED_SINCE : NOT_PUT_BACK);
        }
      }
      return done;
    });
  }
}

/**
 * Removes the stores under a folder of snapshots that were not used for
 * the stated time and that no engine that may run still holds. The
 * folder holds a folder for each workspace, and in it a store for each
 * of its folders. Nothing of another form is touched.
 *
 * @returns How many stores were removed.
 */
export async function sweepStores(root: string, now: number = Date.now()): Promise<number> {
  let removed = 0;
  const entries = async (path: string) => {
    try {
      return await readdir(path, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const lastUsed = async (store: string): Promise<number> => {
    let last = 0;
    for (const one of ['used', join('git', 'index'), '.']) {
      try {
        last = Math.max(last, (await lstat(join(store, one))).mtimeMs);
      } catch {
        // Not there.
      }
    }
    return last;
  };
  for (const workspace of await entries(root)) {
    if (!workspace.isDirectory()) {
      continue;
    }
    const place = join(root, workspace.name);
    for (const entry of await entries(place)) {
      const store = join(place, entry.name);
      if (entry.isDirectory() && entry.name.startsWith('.removing-')) {
        // Left by a removal that did not end.
        await rm(store, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (!entry.isDirectory() || !/^[0-9a-f]{32}$/.test(entry.name)) {
        continue;
      }
      try {
        if (opened.has(await realpath(store))) {
          continue;
        }
        if (now - (await lastUsed(store)) <= SNAPSHOT_KEEPING.idleMs) {
          continue;
        }
        let held = false;
        for (const holder of await entries(join(store, 'git', HELD))) {
          const last = (await lstat(join(store, 'git', HELD, holder.name))).mtimeMs;
          held ||= stillHeld(holder.name, last, now);
        }
        if (held) {
          continue;
        }
        // Moved aside first, in one step, so that no one opens it half removed.
        const aside = join(place, `.removing-${randomBytes(6).toString('hex')}`);
        await rename(store, aside);
        await rm(aside, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Left for the next time.
      }
    }
    // A workspace with no store left.
    await rmdir(place).catch(() => undefined);
  }
  return removed;
}
