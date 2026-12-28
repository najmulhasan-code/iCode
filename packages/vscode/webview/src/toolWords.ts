import type { ToolNote } from '../../src/panelProtocol';

// The words on the box of one tool request: what it is, what it works on,
// and how it ended.
//
// The name of a tool is whatever a model wrote. It is looked up in maps,
// which hold only what was put into them: a name such as "constructor"
// finds nothing there, as it would in an object.

/** For each tool: what it is, in a plain word, and what is said when it was not done. */
const WORDS: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['read_file', ['Read', 'not read']],
  ['search_text', ['Search', 'not searched']],
  ['list_files', ['Files', 'not listed']],
  ['edit_file', ['Edit', 'not changed']],
  ['create_file', ['New file', 'not made']],
  // A command is named by its shell, once that is known.
  ['run_command', ['Command', 'not run']],
  ['command_output', ['Output', 'not read']],
  ['stop_command', ['Stop', 'not stopped']],
]);

const LOOKS: ReadonlySet<string> = new Set([
  'read_file',
  'search_text',
  'list_files',
  'command_output',
]);

/** Whether a request only looks at something: it changes nothing and runs nothing. */
export function isLook(note: ToolNote): boolean {
  return LOOKS.has(note.name);
}

/**
 * How a command that ran is said to have ended when it failed, by the
 * start of the engine's words. A failure with other words is of a command
 * that never ran.
 */
const RAN = /^(exit code|ended|stopped)/;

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
 * matches is said in words.
 */
export function aboutOf(note: ToolNote): string {
  const target = note.target ?? '';
  if (note.name !== 'search_text' && note.name !== 'list_files') {
    return target;
  }
  const about = target.replace(/ in \.$/, '');
  if (note.name === 'search_text' || (about === '' && note.draft !== undefined)) {
    // What the model has not written yet is not known: it could still name a pattern.
    return about;
  }
  const every = about.replace(/^(\*\*\/)?\*(?= in |$)/, 'all files');
  return every === '' ? 'all files' : every.startsWith('in ') ? `all files ${every}` : every;
}

/** What the head of a box says of its request. */
export interface BoxHead {
  /** What it is: a plain word, or the name of the shell. */
  readonly word: string;
  /** The file, the pattern or the command. Empty until the model has written it. */
  readonly what: string;
  /** How it stands, or how it ended. */
  readonly end: string;
  /**
   * `working`: it goes on. `waiting`: the person is asked. `failed`: it did
   * not end well. `quiet`: it is over, or waits for its turn.
   */
  readonly kind: 'working' | 'waiting' | 'failed' | 'quiet';
  /** Why it was not done, in the words of the engine, when they are more than the end says. */
  readonly reason?: string;
}

/** What is known beside the request itself. */
export interface AroundStep {
  /** The reply is still being written: a request without an end goes on. */
  readonly live: boolean;
  /** The person is asked about this request now. */
  readonly asked?: boolean | undefined;
  /** The name of the shell that commands run in. */
  readonly shell?: string | null | undefined;
  /** The command in the background that the request is about. */
  readonly command?: string | undefined;
  /** How the command it started in the background ended, once that is known. */
  readonly ended?: string | undefined;
}

/** How a request that has no end yet stands. */
function goingEnd(note: ToolNote, { live, asked }: AroundStep): Pick<BoxHead, 'end' | 'kind'> {
  if (!live) {
    return { end: 'stopped', kind: 'quiet' };
  }
  if ((note.command?.reading ?? note.change?.reading) === true) {
    // Not said to run: that depends on what the person's words are read as.
    return { end: 'reading your answer', kind: 'working' };
  }
  if (note.command?.waiting === true || note.change?.waiting === true) {
    return asked === true
      ? { end: 'waiting for you', kind: 'waiting' }
      : { end: 'waiting its turn', kind: 'quiet' };
  }
  if (note.draft === 'written') {
    // The model wrote the request whole, and it has not begun: others run first.
    return { end: 'waiting its turn', kind: 'quiet' };
  }
  if (note.lines !== undefined) {
    // The model still writes the request: how far the content of the file is.
    return {
      end: `writing, ${String(note.lines)} ${note.lines === 1 ? 'line' : 'lines'}`,
      kind: 'working',
    };
  }
  // A command runs only once its request is whole.
  return {
    end: note.draft === 'writing' && !isLook(note) ? 'writing' : 'working',
    kind: 'working',
  };
}

/** How a request that was done ended. */
function doneEnd(note: ToolNote, { ended }: AroundStep): string {
  const summary = note.summary ?? 'done';
  switch (note.name) {
    case 'run_command':
      if (!summary.startsWith('runs in the background')) {
        return summary === 'exit code 0' ? 'worked' : summary;
      }
      return ended === undefined ? 'started' : `started, then ${ended}`;
    case 'read_file':
      // The whole file: of how many lines says nothing more.
      return summary.replace(/^(lines 1 to (\d+)) of \2$/, '$1');
    case 'command_output':
    case 'stop_command':
      return endedWords(summary);
    default:
      return summary;
  }
}

/** How the engine says a command in the background ended, as the end of a line. */
export function endedWords(summary: string): string {
  return summary.replace(/^was /, '').replace(/\. Exit code/, ', exit code');
}

/** The words of the box of a tool request. */
export function boxHead(note: ToolNote, around: AroundStep): BoxHead {
  const [word, not] = WORDS.get(note.name) ?? [note.name, 'not done'];
  const named = {
    word: note.name === 'run_command' ? (around.shell ?? word) : word,
    what: note.command?.command ?? around.command ?? aboutOf(note),
  };
  if (note.state === undefined) {
    return { ...named, ...goingEnd(note, around) };
  }
  if (note.state === 'succeeded') {
    return { ...named, end: doneEnd(note, around), kind: 'quiet' };
  }
  if (note.state === 'interrupted') {
    return { ...named, end: 'stopped', kind: 'quiet' };
  }
  const { summary } = note;
  if (note.name === 'run_command' && note.state === 'failed' && RAN.test(summary ?? '')) {
    return {
      ...named,
      // The number a command ended with means little to many people: that it failed does.
      end: summary?.startsWith('exit code') === true ? `failed, ${summary}` : (summary ?? 'failed'),
      kind: 'failed',
    };
  }
  return {
    ...named,
    end: not,
    kind: note.state === 'cancelled' ? 'quiet' : 'failed',
    ...(summary === undefined || summary === 'not started' ? {} : { reason: summary }),
  };
}

/**
 * A path in two parts: its beginning, which is cut short first where there
 * is little room, and the end that tells it from the other paths of a reply.
 */
export function pathEnds(path: string, others: Iterable<string>): readonly [string, string] {
  const parts = path.split(/(?<=[\\/])/);
  const rest = [...others].filter((other) => other !== path);
  let count = 1;
  while (count < parts.length && rest.some((other) => endsAlike(other, parts.slice(-count)))) {
    count += 1;
  }
  return [parts.slice(0, -count).join(''), parts.slice(-count).join('')];
}

function endsAlike(path: string, end: readonly string[]): boolean {
  const parts = path.split(/(?<=[\\/])/).slice(-end.length);
  return parts.join('') === end.join('');
}
