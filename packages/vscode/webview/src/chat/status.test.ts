import type { StopReason } from '@icode/protocol';
import { describe, expect, it } from 'vitest';
import { endingOf, statusOf } from './status';
import type { Shown } from './tasks';
import type { ReplyPart } from '../../../src/chats/replyParts';

const tool = (name: string, more: object = {}): ReplyPart => ({
  kind: 'tool',
  call: 0,
  name,
  ...more,
});
const words = (parts: readonly ReplyPart[], thinking: { elapsedMs?: number }[] = []) =>
  statusOf(parts, thinking).words;

describe('the status of a reply', () => {
  it('says what goes on, by what the engine told last', () => {
    expect(words([])).toBe('Reading your message');
    expect(words([], [{}])).toBe('Thinking');
    expect(words([{ kind: 'text', text: 'Hi' }])).toBe('Typing');
    expect(words([tool('read_file', { target: 'src/a.ts' })])).toBe('Reading a.ts');
    expect(words([tool('search_text', { target: 'total in .' })])).toBe('Searching for total');
    expect(words([tool('create_file', { target: 'src/a.ts', lines: 3 })])).toBe('Writing a.ts');
    expect(words([tool('run_command', { target: 'npm test', output: '' })])).toBe(
      'Running npm test',
    );
    expect(words([tool('fetch_page', { target: 'x' })])).toBe('Using fetch_page x');
    expect(words([tool('undo_changes')])).toBe('Looking at earlier changes');
    // That a message is kept for later is said with the message.
    expect(words([tool('do_next')])).toBe('Thinking');
    expect(words([tool('run_command', { target: 'npm test', state: 'succeeded' })])).toBe(
      'Thinking',
    );
  });

  it('says that a command runs only once it does, and the same words until then', () => {
    const run = { target: 'npm test' };
    for (const before of [{ draft: 'writing' }, { draft: 'written' }, {}]) {
      expect(words([tool('run_command', { ...run, ...before })])).toBe('Wants to run npm test');
    }
  });

  it('asks in plain words for what needs a yes', () => {
    const asked = { waiting: true, always: false };
    const change = { ...asked, change: { path: 'src/pages/index.html' } };
    expect(words([tool('create_file', { change })])).toBe('Can I write index.html?');
    expect(words([tool('edit_file', { change })])).toBe('Can I edit index.html?');
    const command = { ...asked, command: 'Put back to before reply 1: src/a.ts' };
    expect(words([tool('undo_changes', { command })])).toBe('Can I put these files back?');
  });

  it('asks once about several edits of one file, and does not count them as more steps', () => {
    const change = { waiting: true, change: { path: 'src/index.html', edits: 3, left: 1 } };
    const parts = [
      tool('edit_file', { change }),
      tool('edit_file', { call: 1, state: 'failed' }),
      tool('edit_file', { call: 2, draft: 'written', behind: true }),
      tool('edit_file', { call: 3, draft: 'written', behind: true }),
    ];
    expect(statusOf(parts, [])).toMatchObject({ words: 'Can I make these 3 edits to index.html?' });
    expect(statusOf(parts, [])).not.toHaveProperty('then');
    const next = tool('create_file', { call: 4, draft: 'written', behind: true });
    expect(statusOf([...parts, next], [])).toMatchObject({ then: 'Then 1 more step' });
  });

  it('asks once about the changes of several files, and counts only what comes after them', () => {
    const asked = (call: number, name: string, edits?: number) =>
      tool(name, { call, change: { waiting: true, change: { path: 'a.ts', edits } } });
    const waits = { draft: 'written', behind: true };
    const parts = [
      asked(0, 'create_file'),
      asked(1, 'create_file', 2),
      tool('create_file', { call: 2, ...waits }),
    ];
    expect(statusOf(parts, [])).toMatchObject({ words: 'Can I write these 2 files?' });
    expect(statusOf(parts, [])).not.toHaveProperty('then');
    expect(statusOf([...parts, tool('run_command', { call: 3, ...waits })], [])).toMatchObject({
      then: 'Then 1 more step',
    });
    expect(words([asked(0, 'edit_file'), asked(1, 'edit_file')])).toBe('Can I edit these 2 files?');
    expect(words([asked(0, 'edit_file'), asked(1, 'create_file')])).toBe(
      'Can I write and edit these 2 files?',
    );
  });

  it('asks in the words of the model where it gave some', () => {
    const command = { command: 'npm test', waiting: true, always: false };
    const question = 'Shall I run the tests?';
    expect(words([tool('run_command', { command })])).toBe('Can I run this command?');
    expect(words([tool('run_command', { command: { ...command, question } })])).toBe(question);
  });

  it('asks the question also when more follows, and counts it', () => {
    const command = { command: 'npm ci', waiting: true, always: false };
    const later = (call: number) =>
      tool('run_command', { call, draft: 'written', target: 'npm t' });
    const asked = tool('run_command', { command });
    const question = { words: 'Can I run this command?', asks: true };
    expect(statusOf([asked, later(1)], [])).toMatchObject({
      ...question,
      then: 'Then 1 more step',
    });
    expect(statusOf([asked, later(1), later(2)], [])).toMatchObject({
      ...question,
      then: 'Then 2 more steps',
    });
  });

  it('rests while the person is asked, and not while their answer is read', () => {
    const command = { command: 'npm test', waiting: true, always: false };
    expect(statusOf([tool('run_command', { command })], [])).toMatchObject({
      words: 'Can I run this command?',
      rests: true,
    });
    const reading = { ...command, waiting: false, reading: true };
    expect(statusOf([tool('run_command', { command: reading })], [])).toMatchObject({
      words: 'Reading your answer',
      rests: false,
    });
  });

  it('names a long command by its start', () => {
    const long = words([tool('run_command', { target: `echo ${'x'.repeat(99)}` })]);
    expect(long.length).toBeLessThan(60);
    expect(long).toMatch(/…$/);
  });

  it('names a request that only began to be written as thinking', () => {
    expect(words([tool('edit_file', { draft: 'writing' })])).toBe('Thinking');
    // Also one written whole, as long as nobody told what it is about.
    for (const name of ['search_text', 'list_files', 'stop_command']) {
      expect(words([tool(name, { draft: 'written' })])).toBe('Thinking');
    }
  });
});

describe('how a task ended', () => {
  const user = { kind: 'user', text: 'Build it' } as const;
  const work: readonly ReplyPart[] = [tool('create_file', { state: 'succeeded' })];
  const reply = (stopReason: StopReason | undefined, more: object = {}) =>
    ({
      kind: 'reply',
      text: 'Hi',
      ...(stopReason === undefined ? {} : { stopReason }),
      ...more,
    }) as const;
  const said = (...entries: readonly Shown[]) => {
    const ending = endingOf(entries);
    return ending && [ending.words, ending.took].filter((one) => one !== undefined).join(' ');
  };

  it('says that a task is done and how long all of it took', () => {
    expect(said(user, reply('end', { parts: work, elapsedMs: 134_000 }))).toBe('Done in 2m 14s');
    expect(said(user, reply('end', { parts: work, elapsedMs: 4_000 }))).toBe('Done in 4s');
  });

  it('gives no time for a short answer in words, and never one that is not known', () => {
    expect(said(user, reply('end', { elapsedMs: 4_000 }))).toBe('Done');
    expect(said(user, reply('end', { elapsedMs: 14_000 }))).toBe('Done in 14s');
    expect(said(user, reply('end', { parts: work }))).toBe('Done');
    expect(said(user, reply('end', { parts: work, elapsedMs: 40 }))).toBe('Done');
  });

  it.each(['cancelled', 'limit', 'max_tokens', 'refusal'] as const)(
    'says of a reply that ended with %s that it stopped',
    (stopReason) => {
      expect(said(user, reply(stopReason, { parts: work, elapsedMs: 48_000 }))).toBe(
        'Stopped after 48s',
      );
    },
  );

  it('tells a failure from a message that was never sent', () => {
    const error = { kind: 'error', text: 'No answer.' } as const;
    const late = { ...error, elapsedMs: 72_000 };
    expect(said(user, late)).toBe('Failed after 1m 12s');
    expect(said(user, reply(undefined, { parts: work }), { ...error, elapsedMs: 5_000 })).toBe(
      'Failed after 5s',
    );
    expect(said(error)).toBe('Not sent');
  });

  it('says nothing where a saved chat does not know how the reply ended', () => {
    const broke = { kind: 'notice', text: 'This reply broke off.' } as const;
    expect(said(user, reply(undefined), broke)).toBeUndefined();
    expect(said(user, broke)).toBeUndefined();
    expect(said()).toBeUndefined();
  });
});
