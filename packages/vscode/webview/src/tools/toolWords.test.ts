import { describe, expect, it } from 'vitest';
import {
  aboutOf,
  commandRan,
  countOf,
  plainOutput,
  readCount,
  shortPath,
  stateOf,
  verbOf,
} from './toolWords';
import type { ToolNote } from '../../../src/chats/replyParts';

/** The verb of a request with what it is about. */
const say = (note: Partial<ToolNote>, live = true): string => {
  const whole = { call: 0, name: 'read_file', target: 'src/a.ts', ...note };
  return `${verbOf(whole, stateOf(whole, live))} ${aboutOf(whole)}`.trim();
};
const run = { name: 'run_command', target: 'npm test' };

describe('the words for a request', () => {
  it('say what is done, by the tool and by how it stands', () => {
    expect(say({})).toBe('Reading src/a.ts');
    expect(say({ state: 'succeeded' })).toBe('Read src/a.ts');
    expect(say({ name: 'create_file', draft: 'writing' })).toBe('Writing src/a.ts');
    expect(say({ name: 'create_file', draft: 'written' })).toBe('About to write src/a.ts');
    expect(say({ ...run, output: '' })).toBe('Running npm test');
    const command = { command: 'npm test', waiting: true, always: false };
    expect(say({ ...run, command })).toBe('Wants to run npm test');
    // Not said to run while the answer is read.
    const reading = { ...command, waiting: false, reading: true as const };
    expect(say({ ...run, command: reading })).toBe('Wants to run npm test');
  });

  it('are whole also where nobody told what it works on', () => {
    const bare = (name: string, more: Partial<ToolNote> = {}) => {
      const note = { call: 0, name, ...more };
      return `${verbOf(note, stateOf(note, true))} ${aboutOf(note)}`;
    };
    expect(bare('search_text')).toBe('Searching for text');
    expect(bare('search_text', { state: 'refused' })).toBe('Did not search for text');
    expect(bare('list_files', { state: 'refused' })).toBe('Did not search for files');
    expect(bare('create_file', { draft: 'writing', lines: 3 })).toBe('Writing a file');
    expect(bare('command_output')).toBe('Checking on a command');
    expect(bare('stop_command')).toBe('Stopping a command');
  });

  it('never read as done when it was not', () => {
    expect(say({ state: 'failed' })).toBe('Could not read src/a.ts');
    expect(say({ ...run, state: 'refused' })).toBe('Did not run npm test');
    // One that the next step mends is no fault to show.
    const again = {
      state: 'failed',
      summary: 'iCode has to look at the file again first',
    } as const;
    expect(say({ name: 'edit_file', ...again })).toBe('Did not edit src/a.ts');
    expect(say({ ...run, state: 'cancelled' })).toBe('Did not run npm test');
    expect(say({ ...run, state: 'interrupted' })).toBe('Stopped running npm test');
    // A reply that has ended: a request whose end was never told was stopped with it.
    expect(say({}, false)).toBe('Stopped reading src/a.ts');
  });

  it('are plain ones for any other tool, also one with a name every object has', () => {
    for (const name of ['fetch_page', 'constructor', '__proto__']) {
      expect(say({ name, target: 'x', state: 'succeeded' })).toBe('Used x');
    }
  });

  it('say when the chat was summarized to make room, and when it could not be', () => {
    const own = (more: Partial<ToolNote>) => {
      const note = { call: 0, name: 'shorten_chat', ...more };
      return verbOf(note, stateOf(note, true));
    };
    expect(own({})).toBe('Summarizing the chat to make room');
    expect(own({ state: 'succeeded' })).toBe('Summarized the chat to make room');
    expect(own({ state: 'failed' })).toBe('Could not summarize the chat');
  });

  it('say of going back to earlier changes only what the engine says was done', () => {
    const undo = (more: Partial<ToolNote>) => {
      const note = { call: 0, name: 'undo_changes', ...more };
      return verbOf(note, stateOf(note, true));
    };
    expect(undo({})).toBe('Looking at earlier changes');
    expect(undo({ state: 'succeeded', summary: '3 replies' })).toBe('Looked at earlier changes');
    expect(undo({ state: 'succeeded', summary: '1 file put back' })).toBe('1 file put back');
    expect(undo({ state: 'failed', summary: 'left as it is' })).toBe('Could not put files back');
    const command = { command: 'Put back:\na.ts', waiting: true, always: false };
    expect(undo({ command })).toBe('Wants to put files back');
  });
});

describe('the counts beside a request', () => {
  it('are those the engine told, and none is made up', () => {
    const search = (summary: string) =>
      countOf({ call: 0, name: 'search_text', state: 'succeeded', summary });
    expect(search('23 lines in 3 files')).toBe('23 matches');
    expect(search('1 line in 1 file')).toBe('1 match');
    expect(search('200+ lines in 9 files')).toBe('200+ matches');
    expect(search('nothing found')).toBe('no matches');
    expect(countOf({ call: 0, name: 'search_text' })).toBeUndefined();
  });

  it('say how much of a file was read', () => {
    const read = (summary: string) =>
      readCount({ call: 0, name: 'read_file', state: 'succeeded', summary });
    expect(read('lines 1 to 8 of 8')).toBe('8 lines');
    expect(read('lines 1 to 1 of 1')).toBe('1 line');
    expect(read('lines 5 to 8 of 90')).toBe('lines 5 to 8');
  });
});

describe('whether a command that failed ran', () => {
  it('is told by how the engine says it ended', () => {
    const ran = (summary: string) => commandRan({ call: 0, ...run, state: 'failed', summary });
    expect(ran('exit code 1')).toBe(true);
    expect(ran('ended at its time limit')).toBe(true);
    expect(ran('Not run: the folder is gone.')).toBe(false);
  });
});

describe('what a request for files works on', () => {
  it('is said in words where it is all of them', () => {
    const list = (target?: string) =>
      aboutOf({ call: 0, name: 'list_files', ...(target === undefined ? {} : { target }) });
    for (const target of [undefined, '* in .', '**/* in .']) {
      expect(list(target)).toBe('all files');
    }
    expect(list('**/* in src')).toBe('all files in src');
    expect(list('in src')).toBe('all files in src');
    expect(list('**/*.ts in src')).toBe('**/*.ts in src');
    // While the model writes it, nobody knows yet.
    expect(aboutOf({ call: 0, name: 'list_files', draft: 'writing' })).toBe('files');
  });
});

describe('a path on a quiet line', () => {
  it('keeps the file and one folder', () => {
    expect(shortPath('web/src/main.ts')).toBe('src/main.ts');
    expect(shortPath('main.ts')).toBe('main.ts');
    expect(shortPath('web\\src\\main.ts')).toBe('src/main.ts');
  });
});

describe('what a command wrote, as it is shown', () => {
  it('is its text without the marks for a terminal', () => {
    const escape = String.fromCharCode(27);
    expect(plainOutput(`${escape}[31mred${escape}[0m\r\nnext${escape}[2K`)).toBe('red\nnext');
  });
});
