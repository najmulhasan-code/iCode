import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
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

export const SNAPSHOT_LIMITS = {
  /** A new file larger than this is left out of snapshots. */
  maxNewFileBytes: 2 * 1024 * 1024,
  /** The most time one call of the git program may take. */
  gitTimeoutMs: 120_000,
  /** The most a call of the git program may write to its output. */
  maxOutputBytes: 256 * 1024 * 1024,
} as const;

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
}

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

const CHANGED_SINCE = 'it was changed since';
const NOT_SEEN_BEFORE = 'it was not part of what was kept from before';
const NOT_A_FILE = 'it is a link or not a plain file';
const IN_THE_WAY = 'a link or a file stands where a folder was';
const OTHER_REPOSITORY = 'it lies in another repository';
const NAME_NOT_READ = 'its name cannot be read';
const NOT_PUT_BACK = 'it could not be put back for now';
const NOT_REMOVED = 'it could not be removed for now';
/** What putting a file in place says when the file was no longer what it had been. */
const CHANGED_MEANWHILE = 'it was changed by something else in the meantime';

/** The reasons a path is left only for now: taking it back can be tried again. */
export const LEFT_FOR_NOW: ReadonlySet<string> = new Set([NOT_PUT_BACK, NOT_REMOVED]);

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
function isLeftOut(path: string, leftOut: readonly string[]): boolean {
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
   * @returns Nothing when the git program is missing or too old: there are
   *   then no snapshots.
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
    await mkdir(store, { recursive: true });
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
    opened.set(realStore, made);
    return made;
  }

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
      child.stdin?.on('error', () => undefined);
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
    return { id, tooLarge, leftOut: [...new Set([...ignored, ...leftOut])] };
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

  /**
   * What a path holds on the disk now, as the name the store gives that
   * content, or nothing when no plain file is there or it cannot be read.
   */
  async #idAt(path: string): Promise<string | undefined> {
    const real = join(this.#folder, path);
    try {
      return (await lstat(real)).isFile() ? this.idOf(await readFile(real)) : undefined;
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
   */
  restore(
    before: Snapshot,
    after: Snapshot,
    keep: (path: string) => string | undefined = () => undefined,
  ): Promise<readonly RestoredPath[]> {
    return this.#alone(async () => {
      const changes = await this.#changed(before.id, after.id);
      const done: RestoredPath[] = [];
      const leave = (path: string, why: string): void => {
        done.push({ path, state: 'left', why });
      };
      const ways = new Map<string, string | undefined>();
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
              leave(path, CHANGED_SINCE);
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
          } catch (error) {
            const code = (error as { code?: unknown } | null)?.code;
            leave(path, code === 'EEXIST' ? CHANGED_SINCE : NOT_PUT_BACK);
          }
          continue;
        }
        const still = async (): Promise<boolean> =>
          (await way()) === undefined && (await this.#idAt(path)) === change.afterId;
        if (!(await still())) {
          leave(path, CHANGED_SINCE);
          continue;
        }
        if (change.kind === 'added') {
          try {
            await unlink(real);
            done.push({ path, state: 'removed' });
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
        } else {
          leave(path, problem === CHANGED_MEANWHILE ? CHANGED_SINCE : NOT_PUT_BACK);
        }
      }
      return done;
    });
  }
}
