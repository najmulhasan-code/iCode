import { describe, expect, it } from 'vitest';
import { STAYS, type Step, backgroundFacts, lineOf, rowsOf } from './replyRows';
import type { ReplyPart } from '../../../src/chats/replyParts';

const tool = (call: number, name: string, more: object = {}): Step => ({
  kind: 'tool',
  call,
  name,
  ...more,
});
const text = (words: string): ReplyPart => ({ kind: 'text', text: words });
const done = { state: 'succeeded' } as const;

/** The rows in short: words, a question and its answer, or the requests of a box. */
const inShort = (parts: readonly ReplyPart[], live = true) =>
  rowsOf(parts, live).map((row) =>
    row.kind === 'text'
      ? row.text
      : row.kind === 'asked' || row.kind === 'answered'
        ? `${row.kind} ${row.text}`
        : row.kind === 'step'
          ? `box ${String(row.step.call)}`
          : `${row.kind} ${row.steps.map((step) => step.call).join(' ')}`,
  );

describe('the rows of a reply', () => {
  it('give each action a row, and files read one straight after another one row together', () => {
    expect(
      inShort([
        text('I will look.'),
        tool(0, 'list_files'),
        tool(1, 'read_file'),
        tool(2, 'read_file', done),
        // One that could not be read says why, in a box of its own.
        tool(3, 'read_file', { state: 'failed' }),
        tool(4, 'read_file'),
        text('Done.'),
        tool(5, 'run_command'),
      ]),
    ).toEqual(['I will look.', 'box 0', 'reads 1 2', 'box 3', 'reads 4', 'Done.', 'box 5']);
  });

  it('give edits that were made as one change one box', () => {
    const joined = { ...done, summary: 'as one with the step before it' };
    expect(
      inShort([
        tool(0, 'edit_file', done),
        tool(1, 'edit_file', joined),
        tool(2, 'edit_file', done),
      ]),
    ).toEqual(['box 0', 'box 2']);
  });

  it('keep a read that never ended apart from those that did', () => {
    const reads = [tool(0, 'read_file', done), tool(1, 'read_file')];
    expect(inShort(reads)).toEqual(['reads 0 1']);
    expect(inShort(reads, false)).toEqual(['reads 0', 'box 1']);
  });

  it('join files once more than three were changed in a row', () => {
    const edits = [0, 1, 2, 3].map((call) => tool(call, 'edit_file', done));
    expect(inShort(edits.slice(0, 3))).toEqual(['box 0', 'box 1', 'box 2']);
    expect(inShort(edits)).toEqual(['files 0 1 2 3']);
    // One that was refused is never counted with those that were changed.
    expect(inShort([...edits.slice(0, 3), tool(3, 'edit_file', { state: 'refused' })])).toEqual([
      'box 0',
      'box 1',
      'box 2',
      'box 3',
    ]);
  });

  it('put an answered question and its answer after the box they are about', () => {
    const command = { command: 'npm test', waiting: true, always: false };
    const change = { change: { path: 'src/a.ts' }, waiting: false, said: 'no' };
    // Until it is answered, the end of the line asks it.
    expect(inShort([text('Ready.'), tool(0, 'run_command', { command })])).toEqual([
      'Ready.',
      'box 0',
    ]);
    const answered = { ...command, waiting: false, said: 'yes' };
    expect(
      inShort([
        tool(0, 'run_command', { command: { ...answered, question: 'Shall I?' } }),
        tool(1, 'run_command', { command: answered }),
        tool(2, 'edit_file', { change }),
      ]),
    ).toEqual([
      'box 0',
      'asked Shall I?',
      'answered yes',
      'box 1',
      'asked Can I run this command?',
      'answered yes',
      'box 2',
      'asked Can I edit a.ts?',
      'answered no',
    ]);
  });

  it('end with the box a question is about, and go on after the answer', () => {
    const command = { command: 'npm ci', waiting: true, always: false };
    const [first, next] = [
      tool(0, 'run_command', { command }),
      tool(1, 'run_command', { draft: 'written', target: 'npm test' }),
    ];
    expect(inShort([first, next])).toEqual(['box 0']);
    expect(inShort([first, text('Then the tests.')])).toEqual(['box 0']);
    // Once it is answered, what has not begun still waits, until its turn comes.
    const said = tool(0, 'run_command', { command: { ...command, waiting: false, said: 'yes' } });
    const keys = (...parts: Step[]) => rowsOf(parts, true).map(({ key }) => key);
    const answered = ['call 0', 'question 0', 'answer 0'];
    expect(keys(said, { ...next, behind: true })).toEqual(answered);
    expect(keys(said, next)).toEqual([...answered, 'call 1']);
    // A reply that ended asks no more.
    expect(inShort([first, next], false)).toEqual(['box 0', 'box 1']);
  });

  it('show every file of one question before it, and the answer once under the last', () => {
    const change = { change: { path: 'src/a.ts' }, waiting: true };
    const asked = [0, 1].map((call) => tool(call, 'create_file', { change }));
    expect(inShort([...asked, text('Then the tests.')])).toEqual(['box 0', 'box 1']);
    const answered = { ...change, waiting: false, together: 2 };
    expect(
      inShort([
        tool(0, 'create_file', { change: answered }),
        tool(1, 'create_file', { change: { ...answered, said: 'yes' } }),
      ]),
    ).toEqual(['box 0', 'box 1', 'asked Can I write these 2 files?', 'answered yes']);
  });

  it('keep every row and its name while the reply grows', () => {
    const parts = [
      tool(0, 'read_file'),
      tool(1, 'read_file'),
      text(' \n'),
      tool(2, 'run_command'),
      text('Now I '),
      text('know.'),
    ];
    const keys = parts.map((_, count) =>
      rowsOf(parts.slice(0, count + 1), true).map((row) => row.key),
    );
    for (let at = 1; at < keys.length; at += 1) {
      expect(keys[at]?.slice(0, keys[at - 1]?.length)).toEqual(keys[at - 1]);
    }
    expect(inShort(parts)).toEqual(['reads 0 1', 'box 2', 'Now I know.']);
  });

  it('leave out a request until what it is about is known', () => {
    expect(inShort([tool(0, 'edit_file', { draft: 'writing' })])).toEqual([]);
    expect(inShort([tool(0, 'search_text', { draft: 'written' })])).toEqual([]);
    expect(inShort([tool(0, 'search_text')])).toEqual(['box 0']);
    expect(inShort([tool(0, 'edit_file', { draft: 'writing', target: 'a.ts' })])).toEqual([
      'box 0',
    ]);
  });
});

describe('the line beside a row', () => {
  const colorOf = (step: Step, facts = {}, live = true) =>
    rowsOf([step], live).map((row) => lineOf(row, { live, answer: false, facts }))[0];

  it('has the colour of the work', () => {
    expect(colorOf(tool(0, 'read_file'))).toBe('look');
    expect(colorOf(tool(0, 'search_text', done))).toBe('look');
    expect(colorOf(tool(0, 'edit_file', done))).toBe('file');
    expect(colorOf(tool(0, 'any_other', done))).toBe('tool');
    expect(colorOf(tool(0, 'shorten_chat', done))).toBe('memory');
    expect(colorOf(tool(0, 'shorten_chat', { state: 'failed' }))).toBe('bad');
    expect(colorOf(tool(0, 'undo_changes', { ...done, summary: '2 replies' }))).toBe('look');
    expect(colorOf(tool(0, 'undo_changes', { ...done, summary: '2 files put back' }))).toBe('file');
  });

  it('never has the colour of a command that passed before one did', () => {
    const run = (more: object = {}) => tool(0, 'run_command', more);
    expect(colorOf(run())).toBe('tool');
    expect(colorOf(run({ ...done, summary: 'exit code 0' }))).toBe('command');
    expect(colorOf(run({ state: 'failed', summary: 'exit code 1' }))).toBe('bad');
    for (const state of ['refused', 'cancelled', 'interrupted']) {
      expect(colorOf(run({ state }))).toBe('tool');
    }
    // Its reply ended, and its own end was never told.
    expect(colorOf(run(), {}, false)).toBe('tool');
    const started = run({ ...done, summary: 'runs in the background as command 1' });
    expect(colorOf(started)).toBe('tool');
    expect(colorOf(started, { 0: { ended: 'stopped' } })).toBe('tool');
    expect(colorOf(started, { 0: { ended: 'ended, exit code 1' } })).toBe('bad');
    expect(colorOf(started, { 0: { ended: 'ended, exit code 0' } })).toBe('command');
  });
});

describe('what a chat knows of its commands in the background', () => {
  const start = (call: number, command: string, name: string): ReplyPart =>
    tool(call, 'run_command', {
      target: command,
      state: 'succeeded',
      summary: `runs in the background as ${name}`,
    });

  it('is told at the command, also when a later reply found it out', () => {
    const facts = backgroundFacts([
      undefined,
      [start(0, 'npm run dev', 'command 1')],
      [
        tool(0, 'command_output', {
          target: 'command 1',
          state: 'succeeded',
          summary: 'still runs',
        }),
        tool(1, 'stop_command', {
          target: 'command 1',
          state: 'succeeded',
          summary: 'was stopped',
        }),
      ],
      // The engine started again and counts from one: another command.
      [start(0, 'npm start', 'command 1')],
      [tool(0, 'command_output', { target: 'command 1' })],
    ]).map((one): unknown => JSON.parse(one));
    expect(facts).toEqual([
      {},
      { 0: { ended: 'stopped' } },
      { 0: { command: 'npm run dev' }, 1: { command: 'npm run dev' } },
      {},
      { 0: { command: 'npm start' } },
    ]);
  });
});

describe('a message the person sent meanwhile', () => {
  const sent = (key: number, words: string, more: object = {}): ReplyPart => ({
    kind: 'sent',
    key,
    text: words,
    ...more,
  });

  it('stands where the model read it, with what came of it', () => {
    const rows = rowsOf(
      [
        text('One.'),
        tool(0, 'read_file', done),
        sent(2, 'not for students'),
        sent(3, 'and the README', { state: 'dropped' }),
        sent(4, 'and the docs', { state: 'taken' }),
        sent(5, 'faster', { late: true }),
        sent(6, 'and the site', { state: 'left' }),
      ],
      true,
    );
    expect(
      rows.flatMap((row) => (row.kind === 'answered' ? [[row.key, row.text, row.note]] : [])),
    ).toEqual([
      ['sent 2', 'not for students', undefined],
      ['sent 3', 'and the README', 'Not needed any more'],
      ['sent 4', 'and the docs', 'Taken back'],
      ['sent 5', 'faster', STAYS],
      ['sent 6', 'and the site', 'Not started'],
    ]);
  });

  it('that is kept for later is not there, nor is the request that keeps it, and the words around stay apart', () => {
    expect(
      inShort([
        text('Rounded.'),
        sent(2, 'then the README', { state: 'next' }),
        tool(0, 'do_next', done),
        text('I will do that next.'),
      ]),
    ).toEqual(['Rounded.', 'I will do that next.']);
  });
});
