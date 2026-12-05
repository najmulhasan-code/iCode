import type { ToolNote } from '../../src/panelProtocol';

// The words and the icon of one tool request in a reply. A request is said
// as what iCode is doing while it runs, and as what it did once it ended.

/** For each tool: doing it, having done it, and not having done it. */
const VERBS: Readonly<Record<string, readonly [string, string, string]>> = {
  read_file: ['Reading', 'Read', 'Could not read'],
  search_text: ['Searching for', 'Searched for', 'Could not search for'],
  list_files: ['Listing files', 'Listed files', 'Could not list files'],
};

/** One of the editor's own icons for each tool. */
const ICONS: Readonly<Record<string, string>> = {
  read_file: 'file',
  search_text: 'search',
  list_files: 'list-tree',
};

/** What a request that was never run, or not to its end, is said to be. */
const NOT_DONE: Readonly<Record<string, string>> = {
  refused: 'not run',
  cancelled: 'not run, the reply was stopped first',
  interrupted: 'stopped while it ran',
};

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
  const known = VERBS[note.name];
  const [doing, done, failed] = known ?? ['Running', 'Ran', 'Could not run'];
  // A tool without words of its own is named as it is.
  const about = (known === undefined ? [note.name, note.target ?? ''] : [note.target ?? ''])
    .join(' ')
    .trim();
  const say = (verb: string): string => (about === '' ? verb : `${verb} ${about}`);
  const icon = ICONS[note.name] ?? 'tools';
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
  const detail = note.state === 'failed' ? note.summary : NOT_DONE[note.state];
  return {
    icon: 'error',
    label: say(failed),
    ...(detail === undefined ? {} : { detail }),
    running: false,
  };
}
