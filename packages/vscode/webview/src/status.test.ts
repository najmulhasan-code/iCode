import { describe, expect, it } from 'vitest';
import type { ReplyPart } from '../../src/panelProtocol';
import { statusOf } from './status';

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
    expect(words([tool('run_command', { target: 'npm test' })])).toBe('Running npm test');
    expect(words([tool('fetch_page', { target: 'x' })])).toBe('Using fetch_page x');
    expect(words([tool('undo_changes')])).toBe('Looking at earlier changes');
    // That a message is kept for later is said with the message.
    expect(words([tool('do_next')])).toBe('Thinking');
    expect(words([tool('run_command', { target: 'npm test', state: 'succeeded' })])).toBe(
      'Thinking',
    );
  });

  it('asks in plain words for what needs a yes', () => {
    const asked = { waiting: true, always: false };
    const change = { ...asked, change: { path: 'src/pages/index.html' } };
    expect(words([tool('create_file', { change })])).toBe('Can I write index.html?');
    expect(words([tool('edit_file', { change })])).toBe('Can I edit index.html?');
    const command = { ...asked, command: 'Put back to before reply 1: src/a.ts' };
    expect(words([tool('undo_changes', { command })])).toBe('Can I put these files back?');
  });

  it('asks in the words of the model where it gave some', () => {
    const command = { command: 'npm test', waiting: true, always: false };
    const question = 'Shall I run the tests?';
    expect(words([tool('run_command', { command })])).toBe('Can I run this command?');
    expect(words([tool('run_command', { command: { ...command, question } })])).toBe(question);
  });

  it('counts what follows while the question stands further up, under its own box', () => {
    const command = { command: 'npm ci', waiting: true, always: false };
    const later = (call: number) =>
      tool('run_command', { call, draft: 'written', target: 'npm t' });
    const asked = tool('run_command', { command });
    expect(words([asked, later(1)])).toBe('Then 1 more step');
    expect(words([asked, later(1), later(2)])).toBe('Then 2 more steps');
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
    expect(long.length).toBeLessThan(56);
    expect(long).toMatch(/…$/);
  });

  it('names a request that only began to be written as thinking', () => {
    expect(words([tool('edit_file', { draft: 'writing' })])).toBe('Thinking');
  });
});
