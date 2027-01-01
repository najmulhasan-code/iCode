import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, posix, win32 } from 'node:path';

// Where a built-in tool may reach. Every path a model gives goes through
// here before a tool touches the disk, and what this refuses no tool does.
//
// A tool works inside the folders of the workspace the person opened. A
// path is judged twice: as it is written, and as the disk resolves it, so
// that a link inside the workspace cannot lead a tool out of it. Files that
// usually hold secrets are recognised by their names and are not handed to
// a model without the person's word. Nothing of a repository's own
// bookkeeping is read or written by a tool.
//
// A name that is kept from tools is kept under every name it has: the one a
// model wrote, and the one the disk resolves it to. So a link named like a
// file of secrets is not read, wherever it points, and a file of secrets is
// not read through a link with a harmless name. Where the folders of a
// workspace lie inside one another, a path is judged from each of them, and
// what one of them refuses is refused.
//
// The folder where iCode keeps its own files, the saved chats among them, is
// kept from tools by its place, whatever it is called. It lies in the
// workspace when a person opens their home folder, and a tool that reached it
// could read the chats of every project, or change what a chat says.
//
// This protects files that can be recognised by name. It does not find a
// secret written inside an ordinary source file. And it is about the
// built-in tools: a command the person approves runs as the person does.

/** What a tool wants to do with a path. */
export type Access = 'read' | 'write';

/** A path a tool may use. */
export interface Located {
  /** The path as the disk resolves it, with every link followed. */
  readonly real: string;
  /** The same path from the folder of the workspace it is in, with forward slashes. */
  readonly relative: string;
  /** Whether something is there. */
  readonly exists: boolean;
  /** The folder of the workspace it is in, as the disk resolves it. */
  readonly root: string;
  /** The same folder as the client gave it: the name the client knows it by. */
  readonly folder: string;
  /**
   * Whether the path is one through which a change can become something
   * that runs by itself. A change to it waits for the person, unless they
   * asked for it.
   */
  readonly guarded: boolean;
}

/**
 * Folders whose files start things on this computer without the person
 * running anything: tasks and settings of the editor, the setup of a
 * container, hooks of commits, and what an editor reads for its agents from
 * the folder of a host. The pipelines of a host are not among them: they run
 * only after a push, which is a step of its own.
 */
const STARTING_FOLDERS: ReadonlySet<string> = new Set([
  '.vscode',
  '.devcontainer',
  '.husky',
  '.github',
]);

/** The folder of pipelines in a folder of a host. */
const PIPELINES = { host: '.github', folder: 'workflows' } as const;

/**
 * Files from which programs of many kinds read commands to run by
 * themselves, when they lie in a folder whose name begins with a dot: that
 * is where programs keep their settings for a project. A folder of hooks in
 * such a folder is one of them whole.
 */
const COMMAND_FILES: ReadonlySet<string> = new Set([
  'settings.json',
  'settings.local.json',
  'hooks.json',
]);

/**
 * Files of the same kind that stand alone, by their whole name, in any
 * folder. Those of MCP name programs that an editor starts to get tools.
 */
const STARTING_FILES: ReadonlySet<string> = new Set([
  '.devcontainer.json',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  '.lefthook.yml',
  'mcp.json',
  '.mcp.json',
]);

/**
 * Whether a path, as its names in order, is one through which a change
 * can become something that runs by itself on this computer: configuration
 * from which the editor, or git at a commit, starts something without the
 * person running anything. It does not cover what the person runs themselves,
 * such as a build file, nor code that a program they started watches.
 */
export function startsThings(names: readonly string[]): boolean {
  // In any folder on the way: a part of a larger project has its own. And
  // whatever the case of the letters, which some disks do not tell apart.
  const lower = names.map((name) => name.toLowerCase());
  const last = lower.at(-1) ?? '';
  const dotted = lower.slice(0, -1).findIndex((name) => name.startsWith('.'));
  const inside = dotted < 0 ? [] : lower.slice(dotted + 1);
  return (
    lower.some(
      (name, at) =>
        STARTING_FOLDERS.has(name) &&
        !(name === PIPELINES.host && lower[at + 1] === PIPELINES.folder),
    ) ||
    (inside.length > 0 && (COMMAND_FILES.has(last) || inside.slice(0, -1).includes('hooks'))) ||
    STARTING_FILES.has(last) ||
    // A workspace of the editor in one file, with tasks and settings like the folder.
    last.endsWith('.code-workspace') ||
    // The rules every later chat of the agent follows: a change to them
    // would turn what the agent was given into what it is told to do.
    last === 'agents.md'
  );
}

/**
 * Whether a path is guarded: under any name it has, from any folder of the
 * workspace it is in, and with the names of the folder itself.
 */
function guardedIn(folders: readonly string[], views: readonly (readonly string[])[]): boolean {
  const roots = folders.map((root) => root.split(/[\\/]/).filter((name) => name !== ''));
  return (
    views.some(
      (view) =>
        startsThings(view) || roots.some((root) => startsThings([...root.slice(-1), ...view])),
    ) || roots.some((root) => startsThings([...root, '']))
  );
}

/** Why a path is not used. Written for the model to read and act on. */
export interface Refused {
  readonly refused: string;
}

/** The longest path a tool is given. */
const MAX_PATH_LENGTH = 4096;

/**
 * Names of files and folders that usually hold secrets. A name is matched
 * whole, without regard to case. This list is short on purpose and can be
 * added to; it is no promise that everything secret is on it.
 */
const SECRET_NAMES: readonly RegExp[] = [
  /^\.env(\..+)?$/,
  /^\.netrc$/,
  /^\.npmrc$/,
  /^\.pypirc$/,
  /^\.git-credentials$/,
  /^credentials(\.json)?$/,
  /^secrets?\.(json|ya?ml|toml|env)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /\.(pem|key|p8|p12|pfx|keystore|jks|kdbx|tfvars|tfstate)$/,
  /^\.pgpass$/,
  /^\.htpasswd$/,
  /^\.yarnrc\.yml$/,
];
/** Examples of such files, which hold no secret and are read like any file. */
const NOT_SECRET = /^\.env\.(example|sample|template|dist)$/;
/** Folders whose whole content is treated so. */
const SECRET_FOLDERS = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker']);

/**
 * The same names as patterns for a search program, which must leave such
 * files out before it reads anything in them. A little wider than the names
 * above: every file that begins with `.env.` is left out of a search, the
 * examples too.
 */
export const SECRET_GLOBS: readonly string[] = [
  '**/.env',
  '**/.env.*',
  '**/.netrc',
  '**/.npmrc',
  '**/.pypirc',
  '**/.git-credentials',
  '**/credentials',
  '**/credentials.json',
  '**/secret.{json,yml,yaml,toml,env}',
  '**/secrets.{json,yml,yaml,toml,env}',
  '**/id_{rsa,dsa,ecdsa,ed25519}',
  '**/id_{rsa,dsa,ecdsa,ed25519}.pub',
  '**/*.{pem,key,p8,p12,pfx,keystore,jks,kdbx,tfvars,tfstate}',
  '**/.pgpass',
  '**/.htpasswd',
  '**/.yarnrc.yml',
  '**/{.ssh,.aws,.gnupg,.azure,.kube,.docker}/**',
];

/** Names Windows gives to devices, with or without an ending. */
const DEVICE_NAME =
  /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;

/** Whether a file or folder name is one that usually holds secrets. */
export function holdsSecrets(name: string): boolean {
  const lower = name.toLowerCase();
  return !NOT_SECRET.test(lower) && SECRET_NAMES.some((pattern) => pattern.test(lower));
}

/**
 * Whether a path, as a model wrote it, names a file that usually holds
 * secrets. Only the names are looked at, and with doubt it does: what
 * Windows drops from the end of a name is dropped here too, and a path that
 * goes back up can come to a file whose name is not in it.
 */
export function namesSecrets(path: string): boolean {
  const parts = path.split(/[\\/]/);
  if (parts.some((part) => /^\s*\.\.[. ]*$/.test(part))) {
    return true;
  }
  const names = parts
    .map((name) =>
      name
        .replace(/(?!^):.*$/, '')
        .replace(/[. ]+$/, '')
        .trimStart()
        .toLowerCase(),
    )
    .filter((name) => name !== '');
  return (
    names.some((name) => name === '.git' || SECRET_FOLDERS.has(name)) ||
    holdsSecrets(names.at(-1) ?? '')
  );
}

/** Why the names of a path keep it from tools, or nothing. The names are from a folder of the workspace. */
function keptFrom(names: readonly string[], access: Access): string | undefined {
  const lower = names.map((name) => name.toLowerCase());
  // The bookkeeping of the repository is left alone altogether: nothing in
  // it is changed, and what it holds, such as the address of a remote with
  // a token in it, is not read either.
  if (lower.includes('.git')) {
    return access === 'write'
      ? 'nothing inside .git is changed by a tool'
      : 'nothing inside .git is read by a tool';
  }
  if (
    lower.some((name) => SECRET_FOLDERS.has(name)) ||
    (names.length > 0 && holdsSecrets(names[names.length - 1] ?? ''))
  ) {
    return 'the file is one that usually holds secrets, and is not used without the approval of the person';
  }
  return undefined;
}

/** Whether a path is a folder or in it. */
function isWithin(folder: string, way: string, path: typeof posix): boolean {
  const relative = path.relative(folder, way);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The same, whatever the case of the letters, which some disks do not tell apart. */
const liesIn = (folder: string, way: string, path: typeof posix): boolean =>
  isWithin(folder.toLowerCase(), way.toLowerCase(), path);

/** Why a path in the folder of iCode's own files is not used. */
const OF_ICODE = { refused: 'the path is in the folder where iCode keeps its own files' };

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * A path as the disk resolves it. Of one that is not there yet, the part that
 * is there is resolved, and the rest is added to that. Nothing when no part
 * of it is there.
 */
export async function asOnDisk(path: string): Promise<string | undefined> {
  const rest: string[] = [];
  for (let there = path; ;) {
    try {
      return join(await realpath(there), ...rest);
    } catch {
      const up = dirname(there);
      if (up === there) {
        return undefined;
      }
      rest.unshift(basename(there));
      there = up;
    }
  }
}

export class Workspace {
  /** The folders of the workspace, as the disk resolves them. The first is where a relative path starts. */
  readonly #roots: readonly string[];
  /** The same folders as they were given, which can be links to those above. */
  readonly #given: readonly string[];
  /** The folder of iCode's own files, as it was given and as the disk resolves it. */
  readonly #storage: readonly string[];
  readonly #path: typeof posix;

  /** The first folder of the workspace, as the disk resolves it: where a relative path starts. */
  get root(): string {
    return this.#roots[0] ?? '';
  }

  /** The folders of the workspace: each as the disk resolves it, and as it was given. */
  get folders(): readonly { readonly root: string; readonly folder: string }[] {
    return this.#roots.map((root, at) => ({ root, folder: this.#given[at] ?? root }));
  }

  private constructor(
    roots: readonly string[],
    given: readonly string[],
    storage: readonly string[],
    path: typeof posix,
  ) {
    this.#roots = roots;
    this.#given = given;
    this.#storage = storage;
    this.#path = path;
  }

  /**
   * Opens a workspace on its folders. Each must be a whole path to a folder
   * that is there.
   *
   * A folder that is itself kept from tools, or lies in one, such as `.ssh`
   * or `.git`, is no workspace: opened as one, what is in it would lose
   * the name it is kept by.
   *
   * @param storage The folder where iCode keeps its own files, as a whole path. It need not be there yet.
   * @throws Error when no folder is given, one is not a folder, or one is kept from tools. The message names no path.
   */
  static async open(
    folders: readonly string[],
    platform = process.platform,
    storage?: string,
  ): Promise<Workspace> {
    const path = platform === 'win32' ? win32 : posix;
    if (folders.length === 0) {
      throw new Error('a workspace needs a folder');
    }
    const own: string[] = [];
    if (storage !== undefined && path.isAbsolute(storage)) {
      own.push(path.resolve(storage), (await asOnDisk(storage)) ?? path.resolve(storage));
    }
    const roots: string[] = [];
    const given: string[] = [];
    for (const folder of folders) {
      if (typeof folder !== 'string' || !path.isAbsolute(folder)) {
        throw new Error('a folder of the workspace is not a whole path');
      }
      let real: string;
      try {
        real = await realpath(folder);
        if (!(await lstat(real)).isDirectory()) {
          throw new Error('not a folder');
        }
      } catch {
        throw new Error('a folder of the workspace is not there, or is no folder');
      }
      const written = path.resolve(folder);
      for (const way of [real, written]) {
        const kept =
          own.some((folder) => liesIn(folder, way, path)) ||
          way
            .split(/[\\/]/)
            .some(
              (name) => name.toLowerCase() === '.git' || SECRET_FOLDERS.has(name.toLowerCase()),
            );
        if (kept) {
          throw new Error('a folder of the workspace is one that is kept from tools');
        }
      }
      roots.push(real);
      given.push(written);
    }
    return new Workspace(roots, given, own, path);
  }

  /** Whether a path is in the folder of iCode's own files. */
  #ofICode(way: string): boolean {
    return this.#storage.some((folder) => liesIn(folder, way, this.#path));
  }

  /**
   * Where in a folder the files of iCode's own are: the path from there, with
   * forward slashes, or nothing when they are somewhere else. For what walks
   * through a folder without asking about each path, and must leave them out.
   *
   * @param root A folder of the workspace, as the disk resolves it.
   */
  storageIn(root: string): string | undefined {
    const path = this.#path;
    const real = this.#storage.at(-1);
    if (real === undefined || !liesIn(root, real, path)) {
      return undefined;
    }
    const way = isWithin(root, real, path)
      ? path.relative(root, real)
      : path.relative(root.toLowerCase(), real.toLowerCase());
    return way.split(path.sep).join('/');
  }

  /** Every one of some folders that a path is in, with the path from it, in the order of the folders. */
  #within(folders: readonly string[], way: string): { root: string; relative: string }[] {
    const found: { root: string; relative: string }[] = [];
    for (const root of folders) {
      if (isWithin(root, way, this.#path)) {
        found.push({ root, relative: this.#path.relative(root, way) });
      }
    }
    return found;
  }

  /** The first folder of the workspace a real path is in, with the path from it, or nothing. */
  #inside(real: string): { root: string; relative: string } | undefined {
    return this.#within(this.#roots, real)[0];
  }

  /**
   * Judges a path a model gave, for reading or for writing. The answer is
   * the path to use, or why it is not used.
   *
   * A relative path starts at the first folder of the workspace. The path
   * must lie in a folder of the workspace as it is written and as the disk
   * resolves it. For writing, the folder it is in must be there; the file
   * itself need not be.
   */
  async locate(given: unknown, access: Access): Promise<Located | Refused> {
    if (typeof given !== 'string' || given === '' || given.includes('\0')) {
      return { refused: 'the path is not a text' };
    }
    if (given.length > MAX_PATH_LENGTH) {
      return { refused: 'the path is longer than a path may be' };
    }
    const path = this.#path;
    const first = this.#roots[0] ?? '';
    const written = path.resolve(first, given);
    const OUTSIDE = { refused: 'the path is outside the workspace' };
    // A path that is outside as it is written is outside, unless a folder of
    // the workspace is itself reached through a link and the path is written
    // through that link. The disk decides that below, and a path that is
    // outside gets one and the same answer whatever is or is not there.
    const outsideAsWritten = this.#inside(written) === undefined;
    if (path === win32 && /^[\\/]{2}/.test(given)) {
      return { refused: 'the path has a form that is not used' };
    }
    // Before the disk is looked at, so that the answer does not tell what is there.
    if (!outsideAsWritten && this.#ofICode(written)) {
      return OF_ICODE;
    }
    // As the disk resolves it. For something that is not there yet, the
    // folder it would be in is resolved, and the name is added to that.
    let real: string;
    let exists = true;
    try {
      real = await realpath(written);
    } catch (error) {
      if (outsideAsWritten) {
        return OUTSIDE;
      }
      if (codeOf(error) !== 'ENOENT' && codeOf(error) !== 'ENOTDIR') {
        return { refused: 'the path cannot be read' };
      }
      exists = false;
      // Nothing can be resolved there. But a link may be there whose end is
      // not: writing to it would make a file wherever the link points.
      try {
        await lstat(written);
        return { refused: 'the path is a link that leads nowhere' };
      } catch (inner) {
        if (codeOf(inner) !== 'ENOENT' && codeOf(inner) !== 'ENOTDIR') {
          return { refused: 'the path cannot be read' };
        }
      }
      try {
        real = path.join(await realpath(path.dirname(written)), path.basename(written));
      } catch {
        return { refused: 'the folder of the path is not there' };
      }
    }
    const inside = this.#inside(real);
    if (inside === undefined) {
      return outsideAsWritten
        ? OUTSIDE
        : { refused: 'the path leads outside the workspace through a link' };
    }
    if (this.#ofICode(real)) {
      return OF_ICODE;
    }
    const split = (relative: string): string[] =>
      relative.split(path.sep).filter((name) => name !== '');
    const names = split(inside.relative);
    // The path under every name it has: as the disk resolves it and as it
    // is written, from every folder of the workspace it is in, the folders
    // as they were given included.
    const views = [
      ...this.#within(this.#roots, real),
      ...this.#within(this.#roots, written),
      ...this.#within(this.#given, written),
    ].map((found) => split(found.relative));
    // Forms that name a device or a stream of a file, and names Windows
    // changes on the way to the disk. Judged on the part inside the
    // workspace: where the workspace itself is does not count.
    if (
      path === win32 &&
      views.some((view) =>
        view.some((name) => name.includes(':') || /[. ]$/.test(name) || DEVICE_NAME.test(name)),
      )
    ) {
      return { refused: 'the path has a form that is not used' };
    }
    for (const view of views) {
      const kept = keptFrom(view, access);
      if (kept !== undefined) {
        return { refused: kept };
      }
    }
    const folder = this.#given[this.#roots.indexOf(inside.root)] ?? inside.root;
    // Judged under every name the path has, and with the names of the
    // folder of the workspace itself: a folder that is opened as the
    // workspace keeps what it is.
    const guarded = guardedIn([inside.root, folder], views);
    return { real, relative: names.join('/'), exists, root: inside.root, folder, guarded };
  }

  /**
   * Whether a file of the workspace is guarded, by the rule of `locate`. For
   * a file that was changed before: it and its folder may be gone now.
   *
   * @param folder A folder of the workspace, as it was given.
   * @param relative The path from there, with forward slashes.
   */
  guards(folder: string, relative: string): boolean {
    const at = this.#given.indexOf(folder);
    const written = this.#path.resolve(folder, relative);
    const views = [
      relative.split('/'),
      ...this.#within(this.#given, written).map((found) =>
        found.relative.split(this.#path.sep).filter((name) => name !== ''),
      ),
    ];
    return guardedIn([this.#roots[at] ?? folder, folder], views);
  }
}
