import type { ToolNote } from '../../src/panelProtocol';

// The words of one tool request in a reply. A request is said
// as what iCode is doing while it runs, and as what it did once it ended.
//
// The name of a tool is whatever a model wrote. It is looked up in maps,
// which hold only what was put into them: a name such as "constructor"
// finds nothing there, as it would in an object.

/** For each tool: doing it, having done it, not having done it, and waiting to do it. */
const VERBS: ReadonlyMap<string, readonly [string, string, string, string]> = new Map([
  ['read_file', ['Reading', 'Read', 'Could not read', 'Waiting to read']],
  [
    'search_text',
    ['Searching for', 'Searched for', 'Could not search for', 'Waiting to search for'],
  ],
  [
    'list_files',
    [
      'Looking at the files',
      'Looked at the files',
      'Could not look at the files',
      'Waiting to look at the files',
    ],
  ],
  ['edit_file', ['Editing', 'Edited', 'Did not edit', 'Waiting to edit']],
  ['create_file', ['Creating', 'Created', 'Did not create', 'Waiting to create']],
  ['run_command', ['Running', 'Ran', 'Did not run', 'Waiting to run']],
]);

/**
 * How a command that ran is said to have ended when it failed, by the
 * start of the engine's words. A failure with other words is of a command
 * that never ran.
 */
const RAN = /^(exit code|ended|stopped)/;

/** Whether a command that did not end well was started at all. */
export function ranAtAll(note: ToolNote): boolean {
  return (
    note.name === 'run_command' &&
    (note.state === 'interrupted' || (note.state === 'failed' && RAN.test(note.summary ?? '')))
  );
}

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

/**
 * What a request works on, as a person would say it: the place of a search
 * is left out when it is the whole folder, and so are all of its files.
 */
export function aboutOf(note: ToolNote): string {
  const target = note.target ?? '';
  if (note.name !== 'search_text' && note.name !== 'list_files') {
    return target;
  }
  const about = target.replace(/ in \.$/, '');
  return note.name === 'list_files' && /^(\*\*\/)?\*$/.test(about) ? '' : about;
}

/** How a step went, as far as it is worth a word: that all went as it should is not. */
function wentWell(summary: string | undefined): string | undefined {
  return summary === 'exit code 0' || /^lines 1 to (\d+) of \1$/.test(summary ?? '')
    ? undefined
    : summary;
}

export interface ToolLine {
  /** What is or was done, with what it works on. */
  readonly label: string;
  /** How it went, when there is something to say. */
  readonly detail?: string;
  /** Whether it is running now. */
  readonly running: boolean;
  /** Whether it did not end well. */
  readonly failed: boolean;
}

/**
 * The line that stands for a tool request. `live` says that the reply is
 * still being written: a request without an end is then running. In a reply
 * that has ended, such a request was stopped with the reply.
 */
export function toolLine(note: ToolNote, live: boolean): ToolLine {
  const known = VERBS.get(note.name);
  const [doing, done, failed, waiting] = known ?? [
    'Running',
    'Ran',
    'Could not run',
    'Waiting to run',
  ];
  // A tool without words of its own is named as it is.
  const about = (known === undefined ? [note.name, aboutOf(note)] : [aboutOf(note)])
    .join(' ')
    .trim();
  const say = (verb: string): string => (about === '' ? verb : `${verb} ${about}`);
  if (note.state === undefined && live && note.command?.waiting === true) {
    // Nothing runs while the person is asked.
    return { label: 'Wants to run a command', running: false, failed: false };
  }
  if (note.state === undefined && live && note.draft === 'written') {
    // The model wrote the request whole, and it has not begun: others run first.
    return { label: say(waiting), running: false, failed: false };
  }
  if (note.state === undefined && live && note.lines !== undefined) {
    // The model still writes the request: how far the content of the file is.
    return {
      label: say(note.name === 'create_file' ? 'Writing' : doing),
      detail: note.lines === 1 ? '1 line' : `${String(note.lines)} lines`,
      running: true,
      failed: false,
    };
  }
  if (note.state === undefined) {
    return live
      ? { label: say(doing), running: true, failed: false }
      : { label: say(doing), detail: 'stopped', running: false, failed: false };
  }
  if (note.state === 'succeeded') {
    const detail = wentWell(note.summary);
    return {
      label: say(done),
      ...(detail === undefined ? {} : { detail }),
      running: false,
      failed: false,
    };
  }
  // A refusal that came with a reason, as for a change to a file, is said with it.
  const reason =
    note.state === 'failed' || (note.state === 'refused' && note.summary !== undefined)
      ? note.summary
      : NOT_DONE.get(note.state);
  const ran = ranAtAll(note);
  // The number a command ended with means little to many people: that it failed does.
  const detail = ran && reason?.startsWith('exit code') === true ? `it failed, ${reason}` : reason;
  return {
    label: say(ran ? done : failed),
    ...(detail === undefined ? {} : { detail }),
    running: false,
    failed: true,
  };
}
