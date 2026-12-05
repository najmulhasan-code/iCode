import { execFile } from 'node:child_process';
import { lstat, mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Snapshots of a folder, so that what a turn changed in it can be found
// and put back, whoever made the change: a tool that edits, or a command.
//
// The git program is the storage engine, with a store of its own outside
// the folder. The folder's own repository, when it has one, is never read
// or written: not its commits, its index, its configuration or its hooks.
// A snapshot is a tree of the store. What the folder ignores is left out,
// and so is a new file above a fixed size, and a repository inside the
// folder other than its own.

export const SNAPSHOT_LIMITS = {
  /** A new file larger than this is left out of snapshots. */
  maxNewFileBytes: 2 * 1024 * 1024,
  /** The most time one call of the git program may take. */
  gitTimeoutMs: 120_000,
  /** The most a call of the git program may write to its output. */
  maxOutputBytes: 256 * 1024 * 1024,
} as const;

/** The oldest version of the git program that has everything used here. */
const MIN_GIT: readonly [number, number] = [2, 25];

/** One snapshot: the name of its tree, and the new files that were left out for their size. */
export interface Snapshot {
  readonly id: string;
  /** Paths from the folder, with forward slashes. */
  readonly tooLarge: readonly string[];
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
const NOT_PUT_BACK = 'it could not be put back for now';
const NOT_REMOVED = 'it could not be removed for now';

const isId = (value: string): boolean => /^[0-9a-f]{40,64}$/.test(value);

/** The texts of an output of the git program that ends each with a zero byte. */
function listed(output: Buffer): string[] {
  return output
    .toString('utf8')
    .split('\0')
    .filter((one) => one !== '');
}

export class SnapshotStore {
  readonly #git: string;
  readonly #store: string;
  readonly #folder: string;
  readonly #maxNewFileBytes: number;
  /** One call at a time: the store has one index. */
  #last: Promise<unknown> = Promise.resolve();

  private constructor(git: string, store: string, folder: string, maxNewFileBytes: number) {
    this.#git = git;
    this.#store = store;
    this.#folder = folder;
    this.#maxNewFileBytes = maxNewFileBytes;
  }

  /**
   * Opens the store for a folder, and makes it when it is not there yet.
   *
   * @param store A folder of iCode's own, outside `folder`, as a whole path.
   * @param folder The folder snapshots are taken of, as a whole path.
   * @returns Nothing when the git program is missing or too old: there are
   *   then no snapshots.
   * @throws Error when the store cannot be made.
   */
  static async open(
    store: string,
    folder: string,
    options: { readonly git?: string; readonly maxNewFileBytes?: number } = {},
  ): Promise<SnapshotStore | undefined> {
    await mkdir(store, { recursive: true });
    const made = new SnapshotStore(
      options.git ?? 'git',
      store,
      folder,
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
    await writeFile(join(store, 'config'), '');
    await made.#run(['init', '-q']);
    // Every file is kept byte for byte, whatever the folder says of line
    // ends, filters or encodings. What is written here goes before what
    // the folder's own files of attributes say.
    await mkdir(join(store, 'git', 'info'), { recursive: true });
    await writeFile(
      join(store, 'git', 'info', 'attributes'),
      '* -text -eol -filter -ident -working-tree-encoding\n',
    );
    return made;
  }

  /** Runs the git program on the store, and gives what it wrote. */
  #run(args: readonly string[], input?: string): Promise<Buffer> {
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
          if (error) {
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

  /** Takes a snapshot of the folder as it is now. */
  take(): Promise<Snapshot> {
    return this.#alone(() => this.#take());
  }

  async #take(): Promise<Snapshot> {
    // What is new since the last snapshot, by what the folder itself ignores.
    const fresh = listed(await this.#run(['ls-files', '--others', '--exclude-standard', '-z']));
    const tooLarge: string[] = [];
    const leftOut: string[] = [];
    for (const path of fresh) {
      if (path.endsWith('/')) {
        // A repository inside the folder: what it holds is its own to keep.
        leftOut.push(path.slice(0, -1));
        continue;
      }
      try {
        const found = await lstat(join(this.#folder, path));
        if (found.isFile() && found.size > this.#maxNewFileBytes) {
          tooLarge.push(path);
          leftOut.push(path);
        }
      } catch {
        // Gone again meanwhile: there is nothing to take.
      }
    }
    const what = [':(top)', ...leftOut.map((path) => `:(top,exclude,literal)${path}`)];
    await this.#run(
      ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
      what.join('\0'),
    );
    const id = (await this.#run(['write-tree'])).toString('utf8').trim();
    if (!isId(id)) {
      throw new Error('the snapshot store gave no snapshot');
    }
    return { id, tooLarge };
  }

  /** The paths that differ between two snapshots, by what the later one did to the earlier. */
  changed(before: string, after: string): Promise<readonly ChangedPath[]> {
    return this.#alone(() => this.#changed(before, after));
  }

  async #changed(before: string, after: string): Promise<readonly ChangedPath[]> {
    if (!isId(before) || !isId(after)) {
      throw new Error('that is no snapshot');
    }
    const parts = listed(
      await this.#run(['diff-tree', '-r', '-z', '--no-renames', '--name-status', before, after]),
    );
    const changes: ChangedPath[] = [];
    for (let at = 0; at + 1 < parts.length; at += 2) {
      const status = parts[at] ?? '';
      const path = parts[at + 1] ?? '';
      changes.push({
        path,
        kind: status === 'A' ? 'added' : status === 'D' ? 'removed' : 'modified',
      });
    }
    return changes;
  }

  /**
   * Takes back what happened between two snapshots: each path that differs
   * is put back to what the earlier one holds, or taken away when only the
   * later one has it. A path that no longer is what the later snapshot
   * holds is left as it is: something else changed it since, and that is
   * not undone with it.
   *
   * @param keep Asked for each path: why it must be left as it is, such as
   *   changes in the editor that are not saved, or nothing.
   */
  restore(
    before: string,
    after: string,
    keep: (path: string) => string | undefined = () => undefined,
  ): Promise<readonly RestoredPath[]> {
    return this.#alone(async () => {
      const changes = await this.#changed(before, after);
      if (changes.length === 0) {
        return [];
      }
      const now = await this.#take();
      const since = new Set((await this.#changed(after, now.id)).map((one) => one.path));
      const done: RestoredPath[] = [];
      const back: string[] = [];
      for (const { path, kind } of changes) {
        const why = since.has(path) ? CHANGED_SINCE : keep(path);
        if (why !== undefined) {
          done.push({ path, state: 'left', why });
        } else if (kind === 'added') {
          try {
            await unlink(join(this.#folder, path));
            done.push({ path, state: 'removed' });
          } catch {
            done.push({ path, state: 'left', why: NOT_REMOVED });
          }
        } else {
          back.push(path);
        }
      }
      if (back.length > 0) {
        let failed = false;
        try {
          await this.#run(
            [
              'restore',
              `--source=${before}`,
              '--worktree',
              '--pathspec-from-file=-',
              '--pathspec-file-nul',
            ],
            back.map((path) => `:(top,literal)${path}`).join('\0'),
          );
        } catch {
          failed = true;
        }
        for (const path of back) {
          done.push(
            failed ? { path, state: 'left', why: NOT_PUT_BACK } : { path, state: 'restored' },
          );
        }
      }
      return done;
    });
  }
}
