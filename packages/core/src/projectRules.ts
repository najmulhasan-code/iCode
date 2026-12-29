import { open, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { isPathFromFolder, type RulesInUse, type TurnFile } from '@icode/protocol';
import type { Conversation } from './conversation.js';
import type { ChatMessage } from './model.js';
import type { ToolRequest, ToolResult } from './tools.js';
import type { Workspace } from './workspace.js';

// The rules the authors of a project write for coding agents, in a file
// named AGENTS.md at the root of a folder (agents.md). They are told to the
// model as a note with the person's message, never in the system text: the
// system text and every message before stay as they were, so the provider's
// cache of them and the binding of earlier thinking hold. They are told
// once, and again only when they changed, as a note of their own.
//
// A folder below a root can have an AGENTS.md of its own. Those folders are
// listed with the rules of the roots, and the rules of one are told after the
// results of the first tool that works on a file in it, as a note of iCode
// of their own (see NestedRules). Only folders in the list read at the start
// of the turn are told: a file a command made during the turn is not.

/** The file of the rules, at the root of each folder of the workspace. */
export const RULES_FILE = 'AGENTS.md';

/** The most bytes of rules told in all: 32 KiB keeps them a small part of the context. */
export const MAX_RULES_BYTES = 32 * 1024;

/** How every note of project rules begins: the mark the model is told of. */
export const RULES_MARK = 'Project rules (AGENTS.md)';

/** A folder of the workspace. */
export interface RulesFolder {
  /** The folder as the client gave it. */
  readonly root: string;
  /** The name of the folder, as the person knows it. */
  readonly folder: string;
}

/** The rules of one folder of the workspace. */
export interface FolderRules extends RulesFolder {
  readonly text: string;
}

/** The rules of the workspace as they are now, and what of them could not be told. */
export interface ProjectRules {
  readonly folders: readonly FolderRules[];
  /** Whether the last rules were cut to the limit. */
  readonly cut: boolean;
  /** The folders whose rules file is there and was not read: not text, or not a file. */
  readonly unread: readonly RulesFolder[];
  /** The folders below the roots with an AGENTS.md of their own, as far as they are listed. */
  readonly nested?: readonly NestedFolder[];
  /** How many more such folders there are, which are not listed and not told. */
  readonly nestedLeftOut?: number;
  /**
   * Set when the folders below a root could not be listed now. That is not
   * the same as none: the list told before is kept, and no folder is told
   * for the first time.
   */
  readonly nestedUnlisted?: true;
}

/** A folder below a root of the workspace that has an AGENTS.md of its own. */
export interface NestedFolder {
  /** The root it is in, as the disk resolves it. */
  readonly at: string;
  /** The root it is in, as the client gave it. */
  readonly root: string;
  /** The folder from that root, with forward slashes. */
  readonly relative: string;
  /** How the model and the person are told the folder: the name of its root, then the folder. */
  readonly label: string;
}

/** The most bytes of the rules of one folder below a root. */
export const MAX_NESTED_BYTES = 16 * 1024;

/** The most bytes of the rules of folders below the roots told in one chat. */
export const MAX_NESTED_TOTAL = 64 * 1024;

/** The most folders below the roots that are listed, and so can be told. */
export const MAX_NESTED_FOLDERS = 100;

/** How the line that lists the folders below the roots with rules of their own begins. */
const LIST_START = 'Folders with rules of their own:';

/** How every note of the rules of a folder below a root begins. */
export const NESTED_MARK = 'Project rules (AGENTS.md) of the folder';

/**
 * Lists the rules files below a root, as the disk resolves it: their paths
 * from it, with forward slashes, files that are ignored or hidden left out.
 * Nothing when they cannot be listed.
 */
export type FindRules = (root: string) => Promise<readonly string[] | undefined>;

/**
 * The label of a root of the workspace, as folders below it are told: its
 * name, and its place among the roots when another root has the same name.
 */
function rootLabel(workspace: Workspace, folder: string): string {
  const roots = workspace.folders.map((one) => one.folder);
  const name = nameOf(folder);
  return roots.filter((one) => nameOf(one) === name).length > 1
    ? `${name} (${String(roots.indexOf(folder) + 1)})`
    : name;
}

/** Whether a path from the listing can be told: no control characters in it. */
function isPlainPath(path: string): boolean {
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return path !== '';
}

/** The name of a folder by which the model and the person know it. */
function nameOf(folder: string): string {
  const path = /^[A-Za-z]:|\\/.test(folder) ? win32 : posix;
  return path.basename(folder) || folder;
}

/** Text within a number of bytes, cut at the end of a line, so no rule is told half. */
function toLines(text: string, limit: number): { text: string; cut: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= limit) {
    return { text, cut: false };
  }
  const fits = Buffer.from(text, 'utf8').subarray(0, limit).toString('utf8');
  const end = fits.lastIndexOf('\n');
  return { text: end === -1 ? '' : fits.slice(0, end).trimEnd(), cut: true };
}

/** The text of one rules file, or why it is not told. */
async function readRules(
  workspace: Workspace,
  folder: string,
  limit = MAX_RULES_BYTES,
): Promise<{ text: string } | 'none' | 'unread'> {
  // Through the checks of every tool: inside the workspace, no link that
  // leads out, not a file kept from the model.
  const located = await workspace.locate(`${folder}/${RULES_FILE}`, 'read');
  if ('refused' in located || !located.exists) {
    return 'none';
  }
  let handle;
  try {
    // Only a plain file is opened: opening a pipe waits until something
    // writes to it, and the chat would wait with it.
    if (!(await stat(located.real)).isFile()) {
      return 'unread';
    }
    handle = await open(located.real, 'r');
  } catch {
    return 'unread';
  }
  let bytes: Buffer;
  try {
    const found = await handle.stat();
    if (!found.isFile()) {
      return 'unread';
    }
    // At most one byte past the limit: what is past it is cut anyway.
    const buffer = Buffer.alloc(Math.min(found.size, limit + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    bytes = buffer.subarray(0, bytesRead);
  } catch {
    return 'unread';
  } finally {
    await handle.close();
  }
  if (bytes.includes(0)) {
    return 'unread';
  }
  let text: string;
  try {
    // A file cut at the limit may end inside a character: that part is let go.
    text = new TextDecoder('utf-8', { fatal: bytes.length <= limit }).decode(bytes);
  } catch {
    return 'unread';
  }
  return { text: text.trim() };
}

/**
 * Reads the rules of each folder of the workspace, in the order of the
 * folders, within the limit for all. What does not fit is cut at the end
 * of a line, and the folders after it are left out.
 */
export async function readProjectRules(
  workspace: Workspace,
  find?: FindRules,
): Promise<ProjectRules> {
  const folders: FolderRules[] = [];
  const unread: RulesFolder[] = [];
  let left = MAX_RULES_BYTES;
  let cut = false;
  for (const { root, folder } of workspace.folders) {
    const read = await readRules(workspace, root);
    if (read === 'unread') {
      unread.push({ root: folder, folder: nameOf(folder) });
      continue;
    }
    if (read === 'none' || read.text === '') {
      continue;
    }
    if (cut) {
      // No room is left: these rules are left out, and that is said.
      continue;
    }
    const fitted = toLines(read.text, left);
    const text = fitted.text;
    cut = fitted.cut;
    if (text !== '') {
      folders.push({ root: folder, folder: nameOf(folder), text });
      left -= Buffer.byteLength(text, 'utf8');
    }
  }
  const nested: NestedFolder[] = [];
  let nestedLeftOut = 0;
  let nestedUnlisted = false;
  for (const { root, folder } of workspace.folders) {
    if (find === undefined) {
      break;
    }
    const found = await find(root);
    if (found === undefined) {
      nestedUnlisted = true;
      continue;
    }
    const below = found
      .filter((path) => posix.basename(path).toLowerCase() === RULES_FILE.toLowerCase())
      .map((path) => posix.dirname(path))
      .filter((relative) => relative !== '.' && relative !== '' && isPlainPath(relative))
      .sort();
    for (const relative of [...new Set(below)]) {
      if (nested.length < MAX_NESTED_FOLDERS) {
        nested.push({
          at: root,
          root: folder,
          relative,
          label: `${rootLabel(workspace, folder)}/${relative}`,
        });
      } else {
        nestedLeftOut += 1;
      }
    }
  }
  return {
    folders,
    cut,
    unread,
    ...(nested.length === 0 ? {} : { nested }),
    ...(nestedLeftOut === 0 ? {} : { nestedLeftOut }),
    ...(nestedUnlisted ? { nestedUnlisted: true as const } : {}),
  };
}

/** The rules as they are told, without the line that says why they are told now. */
export function rulesBody(rules: ProjectRules): string {
  const parts = rules.folders.map(
    ({ folder, text }) => `For work in the folder ${folder}:\n<rules>\n${text}\n</rules>`,
  );
  for (const { folder } of rules.unread) {
    parts.push(
      `The rules file of the folder ${folder} could not be read: it is not text in UTF-8, or not a file.`,
    );
  }
  if (rules.cut) {
    parts.push('The rules were longer than is told. What follows the last line above is left out.');
  }
  const nested = rules.nested ?? [];
  if (nested.length > 0) {
    const more =
      rules.nestedLeftOut === undefined
        ? ''
        : ` There are ${String(rules.nestedLeftOut)} more, whose rules are not given to you.`;
    parts.push(
      `${LIST_START} ${nested.map(({ label }) => label).join(', ')}. The rules of one are given to you after the results of the first tool that works on a file in it. For a file in a folder, the rules of the closest folder count over those of the folders above it.${more}`,
    );
  }
  return parts.join('\n\n');
}

/** A note of the rules: the first told in a chat, or one that says they changed. */
export function rulesNote(body: string, changed: boolean): string {
  if (body === '') {
    return `${RULES_MARK} changed. There are none now.`;
  }
  return changed
    ? `${RULES_MARK} changed. They are now:\n\n${body}\n\nEnd of the project rules.`
    : `${RULES_MARK}, written by the authors of this project for coding agents. Follow them for work in the folder they name. When the person says otherwise, the person's words count.\n\n${body}\n\nEnd of the project rules.`;
}

/** The rules a note told, or nothing when it is no note of rules. */
function bodyOf(note: string): string | undefined {
  if (!note.startsWith(RULES_MARK) || note.startsWith(NESTED_MARK)) {
    return undefined;
  }
  const start = note.indexOf('\n\n');
  if (start === -1) {
    return '';
  }
  const end = note.lastIndexOf('\n\nEnd of the project rules.');
  return note.slice(start + 2, end === -1 ? undefined : end);
}

/**
 * The rules a conversation was last told, from what it keeps: the notes of
 * its kept messages and those still waiting. Nothing when it was told none.
 */
export function rulesTold(conversation: Conversation): string | undefined {
  let last: string | undefined;
  for (const message of conversation.messages) {
    if (message.role !== 'user') {
      continue;
    }
    // A note is a text of its own that ends with an empty line, and the
    // person's words come last. Results of tools are no text of this kind.
    for (const part of message.parts.slice(0, -1)) {
      if (
        part.kind === 'text' &&
        part.note !== true &&
        part.sent === undefined &&
        part.text.endsWith('\n\n')
      ) {
        last = bodyOf(part.text.slice(0, -2)) ?? last;
      }
    }
  }
  for (const note of conversation.pending) {
    last = bodyOf(note) ?? last;
  }
  return last;
}

/**
 * The note to tell with the next message, when the rules are not what the
 * conversation was last told: all of them when it was told none, and a
 * note that they changed when they are other now.
 */
export function rulesNoteFor(conversation: Conversation, rules: ProjectRules): string | undefined {
  const told = rulesTold(conversation);
  let body = rulesBody(rules);
  if (rules.nestedUnlisted === true && told !== undefined) {
    // Folders below a root that could not be listed now are as they were
    // told: the line that listed them is kept.
    const line = told.split('\n\n').find((part) => part.startsWith(LIST_START));
    if (line !== undefined && !body.includes(LIST_START)) {
      body = body === '' ? line : `${body}\n\n${line}`;
    }
  }
  if (told === undefined) {
    return body === '' ? undefined : rulesNote(body, false);
  }
  return told === body ? undefined : rulesNote(body, true);
}

/**
 * The rules as the person is shown them: the files they come from. Nothing
 * when there are none, and none were taken away by this turn.
 */
export function rulesInUse(rules: ProjectRules, note: string | undefined): RulesInUse | undefined {
  const changed = note?.startsWith(`${RULES_MARK} changed`) === true;
  if (rules.folders.length === 0 && rules.unread.length === 0 && !changed) {
    return undefined;
  }
  const file = ({ root }: RulesFolder): { root: string; path: string } => ({
    root,
    path: RULES_FILE,
  });
  return {
    files: rules.folders.map(file),
    ...(rules.unread.length === 0 ? {} : { unread: rules.unread.map(file) }),
    ...(rules.cut ? { cut: true as const } : {}),
    ...(changed ? { changed: true as const } : {}),
  };
}

/** The rules of a folder below a root as a note: what it holds, or that it holds none. */
export function nestedNote(
  label: string,
  read: { text: string; cut: boolean } | 'none' | 'unread',
  changed: boolean,
): string {
  const head = `${NESTED_MARK} ${label}`;
  if (read === 'none' || (read !== 'unread' && read.text === '')) {
    return `${head}\nThere are none now.`;
  }
  if (read === 'unread') {
    return `${head}\nIts AGENTS.md could not be read: it is not text in UTF-8, or not a file.`;
  }
  const cut = read.cut
    ? '\nThey were longer than is told. What follows the last line above is left out.'
    : '';
  return `${head}\n<rules>\n${read.text}\n</rules>${cut}\n${
    changed ? 'They changed since they were given to you, and these hold now. ' : ''
  }For a file in this folder they count over the rules of the folders above it. When the person says otherwise, the person's words count.`;
}

/** The folder and the rules a note of a folder below a root told, or nothing when it is none. */
function nestedOf(note: string): { label: string; body: string } | undefined {
  if (!note.startsWith(`${NESTED_MARK} `)) {
    return undefined;
  }
  const end = note.indexOf('\n');
  if (end === -1) {
    return undefined;
  }
  const label = note.slice(NESTED_MARK.length + 1, end);
  const start = note.indexOf('\n<rules>\n', end - 1);
  const close = note.lastIndexOf('\n</rules>');
  return {
    label,
    body: start === end && close > start ? note.slice(start + '\n<rules>\n'.length, close) : '',
  };
}

/** The notes of folders below a root in messages and waiting notes, in order. */
function nestedNotesOf(messages: readonly ChatMessage[], pending: readonly string[]): string[] {
  const notes: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user') {
      continue;
    }
    // iCode's notes after results, and notes told with a message of the
    // person: never the person's words, which come last.
    const last = message.parts.at(-1);
    for (const part of message.parts) {
      if (part.kind !== 'text' || part.sent !== undefined) {
        continue;
      }
      if (part.note === true) {
        notes.push(part.text.endsWith('\n\n') ? part.text.slice(0, -2) : part.text);
      } else if (part !== last && part.text.endsWith('\n\n')) {
        notes.push(part.text.slice(0, -2));
      }
    }
  }
  return [...notes, ...pending];
}

/**
 * The notes of project rules that hold in some messages, as they were told:
 * the last of the roots, and the last of each folder below them.
 */
export function rulesNotesIn(messages: readonly ChatMessage[]): string[] {
  const held = new Map<string, string>();
  for (const note of nestedNotesOf(messages, [])) {
    const folder = nestedOf(note)?.label;
    if (folder !== undefined || bodyOf(note) !== undefined) {
      held.set(folder ?? '', note);
    }
  }
  return [...held.values()];
}

/** The rules of folders below a root a conversation was told last, by folder. */
export function nestedTold(conversation: Conversation): Map<string, string> {
  const told = new Map<string, string>();
  for (const note of nestedNotesOf(conversation.messages, conversation.pending)) {
    const found = nestedOf(note);
    if (found !== undefined) {
      told.set(found.label, found.body);
    }
  }
  return told;
}

/** The tools that work on a file or a folder, and which their path names. */
const WORKING_TOOLS: ReadonlyMap<string, 'file' | 'folder'> = new Map([
  ['read_file', 'file'],
  ['edit_file', 'file'],
  ['create_file', 'file'],
  ['list_files', 'folder'],
]);

/** Paths are told apart without case where the disk does so. */
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';
const same = (path: string): string => (FOLD_CASE ? path.toLowerCase() : path);

/**
 * The rules of folders below the roots in one turn: what changed since they
 * were told, at its start, and after the results of each step, the rules of
 * the folders a tool worked in that were not told in the chat yet.
 */
export class NestedRules {
  readonly #workspace: Workspace;
  readonly #listed: readonly NestedFolder[];
  /** The rules told of each folder, by its label, in the chat and in this turn. */
  readonly #told: Map<string, string>;
  /** Folders whose rules did not fit, told so once in this turn. */
  readonly #leftOut = new Set<string>();

  constructor(workspace: Workspace, rules: ProjectRules, conversation: Conversation) {
    this.#workspace = workspace;
    this.#listed = rules.nested ?? [];
    this.#told = nestedTold(conversation);
  }

  /** The folder a label names, from the roots of the workspace: also one no longer listed. */
  #folderOf(label: string): NestedFolder | undefined {
    for (const { root, folder } of this.#workspace.folders) {
      const start = `${rootLabel(this.#workspace, folder)}/`;
      if (label.startsWith(start) && label.length > start.length) {
        return { at: root, root: folder, relative: label.slice(start.length), label };
      }
    }
    return undefined;
  }

  async #read(folder: NestedFolder): Promise<{ text: string; cut: boolean } | 'none' | 'unread'> {
    const read = await readRules(
      this.#workspace,
      `${folder.at}/${folder.relative}`,
      MAX_NESTED_BYTES,
    );
    return typeof read === 'string' ? read : toLines(read.text, MAX_NESTED_BYTES);
  }

  /** The bytes of the rules of folders told in the chat until now. */
  #toldBytes(): number {
    let bytes = 0;
    for (const body of this.#told.values()) {
      bytes += Buffer.byteLength(body, 'utf8');
    }
    return bytes;
  }

  /**
   * The rules files of folders below the roots the model holds in the chat
   * now, in the order they were told: not those told as none or unread,
   * nor one whose path a client would refuse, which would take the others
   * with it.
   */
  files(): TurnFile[] {
    const files: TurnFile[] = [];
    for (const [label, body] of this.#told) {
      const folder = this.#folderOf(label);
      const path = `${folder?.relative ?? ''}/${RULES_FILE}`;
      if (folder !== undefined && body !== '' && isPathFromFolder(path)) {
        files.push({ root: folder.root, path });
      }
    }
    return files;
  }

  /** The notes of folders whose rules changed since they were told, for the start of a turn. */
  async changed(): Promise<string[]> {
    const notes: string[] = [];
    for (const [label, body] of this.#told) {
      // Read where it was, listed now or not: a listing that failed or
      // stopped early does not make rules that are there gone.
      const folder = this.#folderOf(label);
      const read = folder === undefined ? 'none' : await this.#read(folder);
      const text = typeof read === 'string' ? '' : read.text;
      if (text !== body) {
        const note = nestedNote(label, read, true);
        notes.push(note);
        this.#told.set(label, nestedOf(note)?.body ?? '');
      }
    }
    return notes;
  }

  /** The notes to add after the results of a step: the rules of folders worked in, not told yet. */
  async after(requests: readonly ToolRequest[], results: readonly ToolResult[]): Promise<string[]> {
    if (this.#listed.length === 0) {
      return [];
    }
    const worked: NestedFolder[] = [];
    for (const request of requests) {
      const kind = WORKING_TOOLS.get(request.name);
      const result = results.find((one) => one.requestKey === request.key);
      if (
        kind === undefined ||
        request.state !== 'valid' ||
        result === undefined ||
        result.failed
      ) {
        continue;
      }
      const path = request.input.path ?? (kind === 'folder' ? '.' : undefined);
      if (typeof path !== 'string') {
        continue;
      }
      const located = await this.#workspace.locate(path, 'read');
      if ('refused' in located) {
        continue;
      }
      const relative = kind === 'file' ? posix.dirname(located.relative) : located.relative;
      const at = same(located.root);
      const inside = same(relative === '.' ? '' : relative);
      for (const folder of this.#listed) {
        const own = same(folder.relative);
        if (same(folder.at) === at && (inside === own || inside.startsWith(`${own}/`))) {
          if (!worked.includes(folder)) {
            worked.push(folder);
          }
        }
      }
    }
    // The folders above first, so the closest is told last.
    worked.sort((a, b) => a.relative.length - b.relative.length);
    const notes: string[] = [];
    for (const folder of worked) {
      if (this.#told.has(folder.label) || this.#leftOut.has(folder.label)) {
        continue;
      }
      const read = await this.#read(folder);
      const body = typeof read === 'string' ? '' : read.text;
      if (this.#toldBytes() + Buffer.byteLength(body, 'utf8') > MAX_NESTED_TOTAL) {
        this.#leftOut.add(folder.label);
        notes.push(
          `The rules of the folder ${folder.label} are not given to you: the rules of folders given in this chat reached their limit.`,
        );
        continue;
      }
      if (read === 'none' || body === '') {
        // Nothing to tell: the file went away or is empty.
        if (read === 'unread') {
          notes.push(nestedNote(folder.label, read, false));
          this.#told.set(folder.label, '');
        }
        continue;
      }
      notes.push(nestedNote(folder.label, read, false));
      this.#told.set(folder.label, body);
    }
    return notes;
  }
}
