import { open, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { RulesInUse } from '@icode/protocol';
import type { Conversation } from './conversation.js';
import type { Workspace } from './workspace.js';

// The rules the authors of a project write for coding agents, in a file
// named AGENTS.md at the root of a folder (agents.md). They are told to the
// model as a note with the person's message, never in the system text: the
// system text and every message before stay as they were, so the provider's
// cache of them and the binding of earlier thinking hold. They are told
// once, and again only when they changed, as a note of their own.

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
}

/** The name of a folder by which the model and the person know it. */
function nameOf(folder: string): string {
  const path = /^[A-Za-z]:|\\/.test(folder) ? win32 : posix;
  return path.basename(folder) || folder;
}

/** The text of one rules file, or why it is not told. */
async function readRules(
  workspace: Workspace,
  root: string,
): Promise<{ text: string } | 'none' | 'unread'> {
  // Through the checks of every tool: inside the workspace, no link that
  // leads out, not a file kept from the model.
  const located = await workspace.locate(`${root}/${RULES_FILE}`, 'read');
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
    const buffer = Buffer.alloc(Math.min(found.size, MAX_RULES_BYTES + 1));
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
    text = new TextDecoder('utf-8', { fatal: bytes.length <= MAX_RULES_BYTES }).decode(bytes);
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
export async function readProjectRules(workspace: Workspace): Promise<ProjectRules> {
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
    let text = read.text;
    const size = Buffer.byteLength(text, 'utf8');
    if (size > left) {
      // Whole lines only, so no rule is told half.
      const fits = Buffer.from(text, 'utf8').subarray(0, left).toString('utf8');
      const end = fits.lastIndexOf('\n');
      text = end === -1 ? '' : fits.slice(0, end).trimEnd();
      cut = true;
    }
    if (text !== '') {
      folders.push({ root: folder, folder: nameOf(folder), text });
      left -= Buffer.byteLength(text, 'utf8');
    }
  }
  return { folders, cut, unread };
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
  if (!note.startsWith(RULES_MARK)) {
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
      if (part.kind === 'text' && part.text.endsWith('\n\n')) {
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
  const body = rulesBody(rules);
  const told = rulesTold(conversation);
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
