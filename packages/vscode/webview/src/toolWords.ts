import type { ToolNote } from '../../src/panelProtocol';

// The words and the icon of one tool request in a reply. A request is said
// as what iCode is doing while it runs, and as what it did once it ended.
//
// The name of a tool is whatever a model wrote. It is looked up in maps,
// which hold only what was put into them: a name such as "constructor"
// finds nothing there, as it would in an object.

/** For each tool: doing it, having done it, not having done it, and being about to do it. */
const VERBS: ReadonlyMap<string, readonly [string, string, string, string]> = new Map([
  ['read_file', ['Reading', 'Read', 'Could not read', 'About to read']],
  ['search_text', ['Searching for', 'Searched for', 'Could not search for', 'About to search for']],
  ['list_files', ['Listing files', 'Listed files', 'Could not list files', 'About to list files']],
  ['edit_file', ['Editing', 'Edited', 'Did not edit', 'About to edit']],
  ['create_file', ['Creating', 'Created', 'Did not create', 'About to create']],
  ['run_command', ['Running', 'Ran', 'Did not run', 'About to run']],
  [
    'undo_changes',
    // The words of the engine after it say what was done: listed, put back or shown.
    ['Looking at earlier changes', 'Earlier changes', 'Earlier changes', 'About to look back'],
  ],
  // No tool of the model: iCode does it when the chat has grown long.
  [
    'shorten_chat',
    [
      'Summarizing the chat to make room',
      'Summarized the chat to make room',
      'Could not summarize the chat',
      'About to summarize the chat',
    ],
  ],
]);

/**
 * How a command that ran is said to have ended when it failed, by the
 * start of the engine's words. A failure with other words is of a command
 * that never ran.
 */
const RAN = /^(exit code|ended|stopped)/;

/** One of the editor's own icons for each tool. */
const ICONS: ReadonlyMap<string, string> = new Map([
  ['read_file', 'file'],
  ['search_text', 'search'],
  ['list_files', 'list-tree'],
  ['edit_file', 'edit'],
  ['create_file', 'new-file'],
  ['run_command', 'terminal'],
  ['undo_changes', 'discard'],
  ['shorten_chat', 'fold'],
]);

/** What a request that was never run, or not to its end, is said to be. */
const NOT_DONE: ReadonlyMap<string, string> = new Map([
  ['refused', 'not run'],
  ['cancelled', 'not run, the reply was stopped first'],
  ['interrupted', 'stopped while it ran'],
]);

/**
 * What a command wrote, as plain text: the marks a program writes for a
 * terminal to colour its text or move its cursor are left out, since
 * nothing here acts on them.
 */
export function plainOutput(output: string): string {
  // The escape character, then a bracket, numbers and a final letter.
  const marks = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
  return output.replace(marks, '').replace(/\r\n/g, '\n');
}

export interface ToolLine {
  readonly icon: string;
  /** What is or was done, with what it works on. */
  readonly label: string;
  /** How it went, when there is something to say. */
  readonly detail?: string;
  /** Whether it is running now. */
  readonly running: boolean;
}

/**
 * The line that stands for a tool request. `live` says that the reply is
 * still being written: a request without an end is then running. In a reply
 * that has ended, such a request was stopped with the reply.
 */
export function toolLine(note: ToolNote, live: boolean): ToolLine {
  const known = VERBS.get(note.name);
  const [doing, done, failed, soon] = known ?? ['Running', 'Ran', 'Could not run', 'About to run'];
  // A tool without words of its own is named as it is.
  const about = (known === undefined ? [note.name, note.target ?? ''] : [note.target ?? ''])
    .join(' ')
    .trim();
  const say = (verb: string): string => (about === '' ? verb : `${verb} ${about}`);
  const icon = ICONS.get(note.name) ?? 'tools';
  if (note.state === undefined && live && note.command?.waiting === true) {
    // Nothing runs while the person is asked.
    return {
      icon,
      label: note.name === 'undo_changes' ? 'Wants to put files back' : 'Wants to run a command',
      running: false,
    };
  }
  if (
    note.state === undefined &&
    live &&
    (note.command?.reading ?? note.change?.reading) === true
  ) {
    // Not said to run: that depends on what the person's words are read as.
    return { icon, label: 'Reading your answer', running: true };
  }
  if (note.state === undefined && live && note.draft === 'written') {
    // The model wrote the request whole, and it has not begun: others run first.
    return { icon, label: say(soon), running: false };
  }
  if (note.state === undefined && live && note.lines !== undefined) {
    // The model still writes the request: how far the content of the file is.
    return {
      icon,
      label: say(note.name === 'create_file' ? 'Writing' : doing),
      detail: note.lines === 1 ? '1 line' : `${String(note.lines)} lines`,
      running: true,
    };
  }
  if (note.state === undefined) {
    return live
      ? { icon, label: say(doing), running: true }
      : { icon, label: say(doing), detail: 'stopped', running: false };
  }
  if (note.state === 'succeeded') {
    return {
      icon,
      label: say(done),
      ...(note.summary === undefined ? {} : { detail: note.summary }),
      running: false,
    };
  }
  // A refusal that came with a reason, as for a change to a file, is said with it.
  const detail =
    note.state === 'failed' || (note.state === 'refused' && note.summary !== undefined)
      ? note.summary
      : NOT_DONE.get(note.state);
  const ran =
    note.name === 'run_command' &&
    (note.state === 'interrupted' || (note.state === 'failed' && RAN.test(note.summary ?? '')));
  return {
    icon: 'error',
    label: say(ran ? done : failed),
    ...(detail === undefined ? {} : { detail }),
    running: false,
  };
}
