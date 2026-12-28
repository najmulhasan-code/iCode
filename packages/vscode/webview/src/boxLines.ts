import type { ProposedChange } from '@icode/protocol';
import type { ToolNote } from '../../src/panelProtocol';
import { plainOutput } from './toolWords';

// What is in the box of a step: the file as the model writes it, the lines
// that a change takes away and puts in, what a command writes, or the lines
// that a read or a search got.

/** The most lines of a box that are seen at once. More are reached by scrolling. */
export const BOX_LINES = 9;

/** The most characters of one line that are drawn: a file made by a program can be one long line. */
const MAX_LINE_CHARS = 1000;

/** One line of a box. */
export interface BoxLine {
  readonly kind: 'plain' | 'removed' | 'added';
  readonly text: string;
  /** The number of the line in its file, where it is known. */
  readonly number?: number;
}

export type BoxBody =
  /** The last lines of a file while the model writes it, with the number of the first. */
  | {
      readonly kind: 'writing';
      readonly from: number;
      readonly lines: readonly string[];
      readonly numbered: boolean;
    }
  /** Lines that are all there. `end`: the last of them are seen first. */
  | {
      readonly kind: 'lines';
      readonly label: string;
      readonly lines: readonly BoxLine[];
      readonly end: boolean;
    }
  /** What a command wrote, which grows while it runs. */
  | { readonly kind: 'output'; readonly text: string };

/** A line as it is drawn: cut when it is very long, and saying so. */
export function shownText(text: string): string {
  return text.length <= MAX_LINE_CHARS
    ? text
    : `${text.slice(0, MAX_LINE_CHARS)} [${String(text.length - MAX_LINE_CHARS)} more characters]`;
}

/** What a command wrote, each line as it was drawn last, without the empty ones around it. */
export function outputText(output: string): string {
  const text = plainOutput(output)
    .replace(/^\s*\n/, '')
    .trimEnd();
  // A line that a program draws again after a carriage return, such as a
  // bar of progress, shows as it was drawn last.
  return text.includes('\r')
    ? text
        .split('\n')
        .map((line) => line.slice(line.lastIndexOf('\r') + 1))
        .join('\n')
    : text;
}

/** The lines of a change, without the text of any being looked at: a change can have very many. */
function changeLines(change: ProposedChange, created: boolean): readonly BoxLine[] {
  const row = (kind: BoxLine['kind'], first: number) => (text: string, at: number) => ({
    kind,
    text,
    number: first + at,
  });
  return created
    ? change.added.map(row('plain', 1))
    : [
        ...change.before.map(row('plain', change.line - change.before.length)),
        ...change.removed.map(row('removed', change.line)),
        ...change.added.map(row('added', change.line)),
        ...change.after.map(row('plain', change.line + change.removed.length)),
      ];
}

/** Kept for each change, which never changes itself: a reply is drawn many times while it grows. */
const known = new WeakMap<ProposedChange, readonly BoxLine[]>();

/** The lines that a read gave, each after its number and a tab. */
function readLines(output: string): readonly BoxLine[] {
  return output.split('\n').map((line) => {
    const [, number, text] = /^ *(\d+)\t([\s\S]*)$/.exec(line) ?? [];
    return number === undefined || text === undefined
      ? { kind: 'plain', text: line }
      : { kind: 'plain', text, number: Number(number) };
  });
}

/** What is in the box of a step, or nothing when it has nothing to show. */
export function bodyOf(note: ToolNote): BoxBody | undefined {
  if (note.tail !== undefined && note.state === undefined) {
    return {
      kind: 'writing',
      from: note.tail.from,
      lines: note.tail.text.split('\n'),
      // The new text of an edit says nothing of its place in the file yet.
      numbered: note.name === 'create_file',
    };
  }
  if (note.change !== undefined) {
    const { change } = note.change;
    const created = note.name === 'create_file';
    let lines = known.get(change);
    if (lines === undefined) {
      lines = changeLines(change, created);
      known.set(change, lines);
    }
    const done = note.state === undefined || note.state === 'succeeded';
    const label = created
      ? `What ${done ? 'was' : 'would have been'} written`
      : `What ${done ? 'changes' : 'would have changed'}`;
    return lines.length === 0 ? undefined : { kind: 'lines', label, lines, end: created };
  }
  if (note.output === undefined) {
    return undefined;
  }
  if (note.name === 'read_file' && note.state !== undefined) {
    return {
      kind: 'lines',
      label: 'The lines that were read',
      lines: readLines(note.output),
      end: false,
    };
  }
  if ((note.name === 'search_text' || note.name === 'list_files') && note.state !== undefined) {
    return {
      kind: 'lines',
      label: note.name === 'list_files' ? 'The files' : 'The lines that were found',
      lines: note.output.split('\n').map((text) => ({ kind: 'plain', text })),
      end: false,
    };
  }
  const text = outputText(note.output);
  return text === '' ? undefined : { kind: 'output', text };
}
