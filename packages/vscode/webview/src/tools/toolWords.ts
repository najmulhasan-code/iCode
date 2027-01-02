import type { ToolNote } from '../../../src/chats/replyParts';

// The few words the page itself says of a tool request: the verb at the top
// of its box, what it works on, and how many it got. All of them come from
// what the engine told of the request, never from what the work is about.
//
// The name of a tool is whatever a model wrote. It is looked up in maps,
// which hold only what was put into them: a name such as "constructor"
// finds nothing there, as it would in an object.

/** For each tool: doing it, having done it, and the plain word for it. */
const VERBS: ReadonlyMap<string, readonly [string, string, string]> = new Map([
  ['read_file', ['Reading', 'Read', 'read']],
  ['search_text', ['Searching for', 'Searched for', 'search for']],
  ['list_files', ['Searching for', 'Searched for', 'search for']],
  ['edit_file', ['Editing', 'Edited', 'edit']],
  ['create_file', ['Writing', 'Wrote', 'write']],
  ['run_command', ['Running', 'Ran', 'run']],
  ['command_output', ['Checking on', 'Checked on', 'check on']],
  ['stop_command', ['Stopping', 'Stopped', 'stop']],
]);

/** What a tool works on, in words that hold where it was not told. The others need none. */
const UNNAMED: ReadonlyMap<string, string> = new Map([
  ['read_file', 'a file'],
  ['search_text', 'text'],
  ['list_files', 'files'],
  ['edit_file', 'a file'],
  ['create_file', 'a file'],
  ['run_command', 'a command'],
  ['command_output', 'a command'],
  ['stop_command', 'a command'],
]);

/** A list of all files has no pattern to search for. */
const LISTING = ['Listing', 'Listed', 'list'] as const;

const LOOKS: ReadonlySet<string> = new Set([
  'read_file',
  'search_text',
  'list_files',
  'command_output',
]);

const FILES: ReadonlySet<string> = new Set(['edit_file', 'create_file']);

/** Whether a request only looks at something: it changes nothing and runs nothing. */
export function isLook(note: ToolNote): boolean {
  return LOOKS.has(note.name);
}

/** Whether a request writes to one file. */
export function isFileStep(note: ToolNote): boolean {
  return FILES.has(note.name);
}

/**
 * How a command that ran is said to have ended when it failed, by the
 * start of the engine's words. A failure with other words is of a command
 * that never ran.
 */
const RAN = /^(exit code|ended|stopped)/;

/** Whether a command that failed ran at all. */
export function commandRan(note: ToolNote): boolean {
  return (
    note.state === 'succeeded' ||
    note.state === 'interrupted' ||
    (note.state === 'failed' && RAN.test(note.summary ?? ''))
  );
}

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
 * is left out when it is the whole folder, and a pattern that every file
 * matches is said in words. Never nothing for a tool whose verb needs more.
 */
export function aboutOf(note: ToolNote): string {
  const target = note.target ?? '';
  const unnamed = UNNAMED.get(note.name) ?? '';
  if (note.name !== 'search_text' && note.name !== 'list_files') {
    return target === '' ? unnamed : target;
  }
  const about = target.replace(/ in \.$/, '');
  // Of what the model has not written yet nobody knows: it could still name a pattern.
  const unknown = about === '' && (note.draft !== undefined || note.state === 'refused');
  if (note.name === 'search_text' || unknown) {
    return about === '' ? unnamed : about;
  }
  const every = about.replace(/^(\*\*\/)?\*(?= in |$)/, 'all files');
  return every === '' ? 'all files' : every.startsWith('in ') ? `all files ${every}` : every;
}

/**
 * Whether what a request is about is known, so that words about it can be
 * whole. It is from when the request is looked at or run; before, only once
 * the model has written that part of it.
 */
export function isKnown(note: ToolNote): boolean {
  return (
    note.draft === undefined ||
    note.target !== undefined ||
    note.lines !== undefined ||
    (note.draft === 'written' && !UNNAMED.has(note.name))
  );
}

/** Whether a request was one change with the one before it, whose box shows all of it. */
export function isInBoxBefore(note: ToolNote): boolean {
  return note.summary === 'as one with the step before it';
}

/** The last name of a path. */
export function fileName(path: string): string {
  return path.split(/[\\/]/).findLast((name) => name !== '') ?? path;
}

/** The last name of a path with the folder it is in: enough to know a file by. */
export function shortPath(path: string): string {
  return path
    .split(/[\\/]/)
    .filter((name) => name !== '')
    .slice(-2)
    .join('/');
}

/**
 * How a request stands. `soon`: it is written whole and has not begun. A
 * command is that until the engine tells what it writes, which it does from
 * the moment it runs: before that, the person may still be asked.
 * `not`: it was never done, because the person or the engine said no.
 */
export type StepState =
  'going' | 'soon' | 'asked' | 'reading' | 'done' | 'failed' | 'not' | 'stopped';

/** Where a request stands, from what was told of it. `live`: its reply is still being written. */
export function stateOf(note: ToolNote, live: boolean): StepState {
  if (note.state === undefined) {
    return openStateOf(note, live);
  }
  switch (note.state) {
    case 'succeeded':
      return 'done';
    case 'failed':
      // An edit that did not fit is mended by the next step: nothing is wrong yet.
      return note.summary === 'iCode has to look at the file again first' ? 'not' : 'failed';
    case 'interrupted':
      // Nobody stopped it when another reason is given: its time was over.
      return note.summary === undefined || note.summary === 'stopped' ? 'stopped' : 'failed';
    case 'refused':
    case 'cancelled':
      return 'not';
  }
}

/** Where a request stands that has no end yet. */
function openStateOf(note: ToolNote, live: boolean): StepState {
  if (!live) {
    // Its end was never told: the reply ended first.
    return 'stopped';
  }
  if ((note.command?.reading ?? note.change?.reading) === true) {
    return 'reading';
  }
  if (note.command?.waiting === true || note.change?.waiting === true) {
    return 'asked';
  }
  return note.draft === 'written' || (note.name === 'run_command' && note.output === undefined)
    ? 'soon'
    : 'going';
}

/** What a request to go back to earlier changes did or would do. Its words are whole without a target. */
function undoWords(note: ToolNote, state: StepState): string {
  switch (state) {
    case 'done':
      return putBack(note) ? (note.summary ?? '') : 'Looked at earlier changes';
    case 'failed':
      return 'Could not put files back';
    case 'not':
      return 'Did not put files back';
    case 'stopped':
      return 'Stopped looking at earlier changes';
    case 'asked':
    case 'reading':
      return 'Wants to put files back';
    case 'soon':
      return 'About to look at earlier changes';
    case 'going':
      return 'Looking at earlier changes';
  }
}

/**
 * What was done to keep a long chat going. It is no tool of the model: iCode
 * does it by itself, so it is never asked about.
 */
function shortenWords(state: StepState): string {
  switch (state) {
    case 'done':
      return 'Summarized the chat to make room';
    case 'failed':
    case 'not':
      return 'Could not summarize the chat';
    case 'stopped':
      return 'Stopped summarizing the chat';
    default:
      return 'Summarizing the chat to make room';
  }
}

/** Whether a request to go back to earlier changes put files back, and did not only list them. */
export function putBack(note: ToolNote): boolean {
  return note.name === 'undo_changes' && (note.summary ?? '').endsWith(' put back');
}

export function verbOf(note: ToolNote, state: StepState): string {
  if (note.name === 'undo_changes') {
    return undoWords(note, state);
  }
  if (note.name === 'shorten_chat') {
    return shortenWords(state);
  }
  const listing = note.name === 'list_files' && aboutOf(note).startsWith('all files');
  const [now, done, plain] = listing
    ? LISTING
    : (VERBS.get(note.name) ?? (['Using', 'Used', 'use'] as const));
  switch (state) {
    case 'going':
      return now;
    case 'done':
      return done;
    case 'failed':
      return `Could not ${plain}`;
    case 'not':
      return `Did not ${plain}`;
    case 'stopped':
      return `Stopped ${now.toLowerCase()}`;
    case 'asked':
    case 'reading':
      // Nothing is done while the person is asked, or while their answer is read.
      return `Wants to ${plain}`;
    case 'soon':
      // Whether a command runs is not decided before it does.
      return `${note.name === 'run_command' ? 'Wants' : 'About'} to ${plain}`;
  }
}

/** How many a search or a list got, in the words of the engine made short. */
export function countOf(note: ToolNote): string | undefined {
  const summary = note.summary ?? '';
  if (note.state !== 'succeeded') {
    return undefined;
  }
  if (note.name === 'search_text') {
    const [, count] = /^(\d+\+?) lines?\b/.exec(summary) ?? [];
    return count === undefined ? 'no matches' : `${count} ${count === '1' ? 'match' : 'matches'}`;
  }
  if (note.name === 'list_files') {
    return /^\d/.test(summary) ? summary : 'no matches';
  }
  return undefined;
}

/** How much of a file was read: all its lines, or the first and the last of them. */
export function readCount(note: ToolNote): string {
  const [, from, to, all] = /^lines (\d+) to (\d+) of (\d+)$/.exec(note.summary ?? '') ?? [];
  if (from === undefined || all === undefined) {
    return note.state === 'succeeded' ? (note.summary ?? '') : '';
  }
  return from === '1' && to === all
    ? all === '1'
      ? '1 line'
      : `${all} lines`
    : `lines ${from} to ${to ?? ''}`;
}

/** How the engine says a command in the background ended, as the end of a line. */
export function endedWords(summary: string): string {
  return summary.replace(/^was /, '').replace(/\. Exit code/, ', exit code');
}

/** How many files a request put back, from the words of the engine. */
export function putBackCount(note: ToolNote): number {
  const [, count = '0'] = /^(\d+) files? put back$/.exec(note.summary ?? '') ?? [];
  return Number(count);
}

/** Whether what ended in the background ended well: only an exit code of 0 says so. */
export function endedWell(ended: string): boolean {
  return /\bexit code 0$/.test(ended);
}

/** The question about everything that waits for one yes. */
export function questionAbout(
  waiting: readonly ToolNote[],
  nameOf: (path: string) => string = fileName,
): string {
  const [first] = waiting;
  if (first === undefined) {
    return 'Can I go on?';
  }
  if (waiting.length === 1) {
    return questionOf(first, nameOf);
  }
  const made = waiting.filter(({ name }) => name === 'create_file').length;
  const verb = made === waiting.length ? 'write' : made === 0 ? 'edit' : 'write and edit';
  return `Can I ${verb} these ${String(waiting.length)} files?`;
}

/**
 * The question of a request that needs a yes: the model's own words, or a
 * plain one where it gave none, with the file by the name it is given.
 */
export function questionOf(step: ToolNote, nameOf: (path: string) => string = fileName): string {
  if (step.command?.question !== undefined) {
    return step.command.question;
  }
  if (step.name === 'undo_changes') {
    return 'Can I put these files back?';
  }
  if (step.change === undefined) {
    return 'Can I run this command?';
  }
  const { path, edits = 1 } = step.change.change;
  return edits > 1
    ? `Can I make these ${String(edits)} edits to ${nameOf(path)}?`
    : `Can I ${step.name === 'create_file' ? 'write' : 'edit'} ${nameOf(path)}?`;
}
