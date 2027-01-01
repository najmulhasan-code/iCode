import type { ProposedChange } from '@icode/protocol';
import { plainOutput } from './toolWords';
import type { ToolNote } from '../../../src/chats/replyParts';

// What is in the box of a step: the file as the model writes it, the lines
// that a change takes away and puts in, what a command wrote, or the files
// that a search found.

/** The most characters of one line that are drawn: a file made by a program can be one long line. */
const MAX_LINE_CHARS = 1000;

export interface CodeLine {
  /** `gap`: lines of the file that stay as they are and are left out here. The text says where it goes on. */
  readonly kind: 'plain' | 'removed' | 'added' | 'gap';
  readonly text: string;
}

/** The lines of a file in a box, and the number of the first of them among all that were written. */
export interface CodeLines {
  readonly from: number;
  readonly lines: readonly CodeLine[];
}

/** A line as it is drawn: cut when it is very long, and saying so. */
export function shownText(text: string): string {
  return text.length <= MAX_LINE_CHARS
    ? text
    : `${text.slice(0, MAX_LINE_CHARS)} [${String(text.length - MAX_LINE_CHARS)} more characters]`;
}

/** The lines of a change, without the text of any being looked at: a change can have very many. */
function changeLines(change: ProposedChange): CodeLines {
  const row = (kind: CodeLine['kind']) => (text: string) => ({ kind, text });
  return {
    from: 1,
    lines:
      change.kind === 'create'
        ? change.added.map(row('plain'))
        : [change, ...(change.more ?? [])].flatMap((place, at, all) => {
            const before = all[at - 1];
            const from = place.line - place.before.length;
            // Of one place alone, the head of the box names the line.
            const shown =
              before !== undefined
                ? before.line + before.removed.length + before.after.length
                : all.length > 1
                  ? 1
                  : from;
            return [
              ...(from > shown ? [{ kind: 'gap' as const, text: `line ${String(from)}` }] : []),
              ...place.before.map(row('plain')),
              ...place.removed.map(row('removed')),
              ...place.added.map(row('added')),
              ...place.after.map(row('plain')),
            ];
          }),
  };
}

/** Kept for each change, which never changes itself: a reply is drawn many times while it grows. */
const known = new WeakMap<ProposedChange, CodeLines>();

/** The lines a step writes to its file, or nothing when they are not known, as in a chat opened again. */
export function codeOf(note: ToolNote): CodeLines | undefined {
  if (note.tail !== undefined && note.state === undefined) {
    return {
      from: note.tail.from,
      lines: note.tail.text.split('\n').map((text) => ({ kind: 'plain', text })),
    };
  }
  if (note.change === undefined) {
    return undefined;
  }
  const { change } = note.change;
  const lines = known.get(change) ?? changeLines(change);
  known.set(change, lines);
  return lines;
}

/** Where the engine left out the middle of what a command wrote. */
const LEFT_OUT = '[... output left out here ...]';

/** What a command wrote, line by line, and whether all of its lines are there. */
export interface OutputLines {
  readonly lines: readonly string[];
  readonly whole: boolean;
}

/** The lines of what a command wrote, each as it was drawn last, without the empty ones around them. */
export function outputLines(output: string): OutputLines {
  const lines = plainOutput(output)
    .replace(/^\s*\n/, '')
    .trimEnd()
    .split('\n')
    // A line that a program draws again after a carriage return, such as a
    // bar of progress, shows as it was drawn last.
    .map((line) => line.slice(line.lastIndexOf('\r') + 1));
  return {
    lines: lines.length === 1 && lines[0] === '' ? [] : lines,
    whole: !lines.includes(LEFT_OUT),
  };
}

/** A file that a search or a list found, with how many lines of it match, where that is known. */
export interface FoundFile {
  readonly path: string;
  readonly count?: number;
}

/** What a list of lines ends with when there were more than are kept to be shown. */
const CUT = /^\[(\d+) more lines?, not shown here\]$/;

/** The files a search or a list found, and whether there were others. */
export function foundFiles(note: ToolNote): { files: readonly FoundFile[]; others: boolean } {
  const lines = note.output === undefined || note.output === '' ? [] : note.output.split('\n');
  const cut = CUT.test(lines.at(-1) ?? '');
  const others = cut || /^\d+\+/.test(note.summary ?? '');
  const taken = cut ? lines.slice(0, -1) : lines;
  if (note.name === 'list_files') {
    return { files: taken.map((path) => ({ path })), others };
  }
  const counts = new Map<string, number>();
  for (const line of taken) {
    // The lines around a match have a dash in place of the colon.
    const path = /^(.+?):\d+:/.exec(line)?.[1];
    if (path !== undefined) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  return {
    // With some left out, a count of the rest would say too little.
    files: [...counts].map(([path, count]) => (others ? { path } : { path, count })),
    others,
  };
}
