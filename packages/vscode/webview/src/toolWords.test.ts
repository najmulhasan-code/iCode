import { describe, expect, it } from 'vitest';
import type { ToolNote } from '../../src/panelProtocol';
import { type AroundStep, aboutOf, boxHead, pathEnds, plainOutput } from './toolWords';

/** The head of a box as it reads, and how it stands. */
const say = (note: Partial<ToolNote>, around: Partial<AroundStep> = {}): string => {
  const head = boxHead(
    { call: 0, name: 'read_file', target: 'src/a.ts', ...note },
    { live: true, ...around },
  );
  return `${head.word} | ${head.what} | ${head.end} | ${head.kind}`;
};
const run = { name: 'run_command', target: 'npm test' };

describe('the head of a box', () => {
  it('says what it is, what it works on, and how it stands', () => {
    expect(say({})).toBe('Read | src/a.ts | working | working');
    expect(say({ state: 'succeeded', summary: 'lines 1 to 8 of 8' })).toBe(
      'Read | src/a.ts | lines 1 to 8 | quiet',
    );
    expect(say({ state: 'succeeded', summary: 'lines 1 to 8 of 90' })).toBe(
      'Read | src/a.ts | lines 1 to 8 of 90 | quiet',
    );
    expect(
      say({
        name: 'search_text',
        target: 'days in .',
        state: 'succeeded',
        summary: '3 lines in 2 files',
      }),
    ).toBe('Search | days | 3 lines in 2 files | quiet');
    expect(say({ name: 'create_file', state: 'succeeded', summary: '21 lines' })).toBe(
      'New file | src/a.ts | 21 lines | quiet',
    );
  });

  it('names a command by its shell, and never takes a request for a run', () => {
    expect(say(run, { shell: 'zsh' })).toBe('zsh | npm test | working | working');
    expect(say({ ...run, draft: 'writing' })).toBe('Command | npm test | writing | working');
    expect(say({ ...run, draft: 'written' })).toBe('Command | npm test | waiting its turn | quiet');
    const asks = { ...run, command: { command: 'npm test', waiting: true, always: false } };
    expect(say(asks, { asked: true })).toBe('Command | npm test | waiting for you | waiting');
    expect(say(asks)).toBe('Command | npm test | waiting its turn | quiet');
    expect(
      say({
        ...run,
        command: { command: 'npm test', waiting: false, always: false, reading: true },
      }),
    ).toBe('Command | npm test | reading your answer | working');
  });

  it('says how a command ended', () => {
    const ended = (summary: string, state: 'succeeded' | 'failed' = 'failed') =>
      boxHead({ call: 0, ...run, state, summary }, { live: true });
    expect(ended('exit code 0', 'succeeded').end).toBe('worked');
    expect(ended('exit code 1')).toMatchObject({ end: 'failed, exit code 1', kind: 'failed' });
    expect(ended('ended at its time limit').end).toBe('ended at its time limit');
    // One that never ran is not said to have failed while it ran, and says why.
    expect(ended('Not run: the folder is gone.')).toMatchObject({
      end: 'not run',
      kind: 'failed',
      reason: 'Not run: the folder is gone.',
    });
  });

  it('says started of a command in the background, then what is true', () => {
    const start = { ...run, state: 'succeeded', summary: 'runs in the background as command 2' };
    expect(say(start as ToolNote)).toBe('Command | npm test | started | quiet');
    expect(say(start as ToolNote, { ended: 'stopped' })).toBe(
      'Command | npm test | started, then stopped | quiet',
    );
    const look = { name: 'command_output', target: 'command 2', state: 'succeeded' } as const;
    // It is named by the command, and by its number only where that is not known.
    expect(say({ ...look, summary: 'still runs' }, { command: 'npm run dev' })).toBe(
      'Output | npm run dev | still runs | quiet',
    );
    expect(say({ ...look, summary: 'ended. Exit code 0' })).toBe(
      'Output | command 2 | ended, exit code 0 | quiet',
    );
  });

  it('never reads as done when it was not', () => {
    for (const [name, end] of [
      ['read_file', 'not read'],
      ['create_file', 'not made'],
      ['edit_file', 'not changed'],
      ['run_command', 'not run'],
      ['fetch_page', 'not done'],
    ] as const) {
      expect(boxHead({ call: 0, name, state: 'refused' }, { live: true }).end).toBe(end);
      expect(boxHead({ call: 0, name, state: 'cancelled' }, { live: true }).end).toBe(end);
    }
    expect(say({ state: 'interrupted' })).toBe('Read | src/a.ts | stopped | quiet');
    // A reply that has ended: a request whose end was never told was stopped with it.
    expect(say({}, { live: false })).toBe('Read | src/a.ts | stopped | quiet');
  });

  it('says how far a file is written', () => {
    expect(say({ name: 'create_file', draft: 'writing', lines: 1 })).toBe(
      'New file | src/a.ts | writing, 1 line | working',
    );
  });

  it('names a tool it has no words for as it is, also one with a name every object has', () => {
    for (const name of ['fetch_page', 'constructor', '__proto__']) {
      expect(boxHead({ call: 0, name, state: 'succeeded' }, { live: false })).toEqual({
        word: name,
        what: '',
        end: 'done',
        kind: 'quiet',
      });
    }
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
    expect(aboutOf({ call: 0, name: 'list_files', draft: 'writing' })).toBe('');
  });
});

describe('a path in the head of a box', () => {
  it('keeps the end that tells it from the other files of the reply', () => {
    const all = ['app/src/index.ts', 'web/src/index.ts', 'web/src/main.ts'];
    expect(pathEnds('web/src/main.ts', all)).toEqual(['web/src/', 'main.ts']);
    expect(pathEnds('web/src/index.ts', all)).toEqual(['', 'web/src/index.ts']);
    expect(pathEnds('index.ts', ['src/index.ts'])).toEqual(['', 'index.ts']);
    expect(pathEnds('src\\a.ts', [])).toEqual(['src\\', 'a.ts']);
  });
});

describe('what a command wrote, as it is shown', () => {
  it('is its text without the marks for a terminal', () => {
    const escape = String.fromCharCode(27);
    expect(plainOutput(`${escape}[31mred${escape}[0m\r\nnext${escape}[2K`)).toBe('red\nnext');
  });
});
