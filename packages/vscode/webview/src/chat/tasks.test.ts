import { describe, expect, it } from 'vitest';
import type { ChatEntry } from '../../../src/panelProtocol';
import { dayWords, daysOf, newestOf, tasksOf } from './tasks';

const user = (text: string, at?: number): ChatEntry => ({
  kind: 'user',
  text,
  ...(at === undefined ? {} : { at }),
});
const reply: ChatEntry = { kind: 'reply', text: 'ok', stopReason: 'end' };
const error: ChatEntry = { kind: 'error', text: 'no key' };

describe('the tasks of a conversation', () => {
  it('each begin with a message of the person', () => {
    const tasks = tasksOf([user('a'), reply, user('b'), { ...reply, text: 'c' }, user('d')]);
    expect(tasks.map(({ first, entries }) => [first, entries.length])).toEqual([
      [0, 2],
      [2, 2],
      [4, 1],
    ]);
  });

  it('do not take in a failure that came after their reply had ended', () => {
    expect(tasksOf([user('a'), reply, error]).map(({ first }) => first)).toEqual([0, 2]);
    // A reply that broke off has no reason to stop: the failure is its end.
    const broken: ChatEntry = { kind: 'reply', text: 'half' };
    expect(tasksOf([user('a'), broken, error])).toHaveLength(1);
    // A saved chat says so below it: what fails then is a new message.
    const notice: ChatEntry = { kind: 'notice', text: 'broke off' };
    expect(tasksOf([user('a'), broken, notice, error]).map(({ first }) => first)).toEqual([0, 3]);
  });

  it('have as their newest the last one the person began, whatever failed after it', () => {
    expect(newestOf(tasksOf([user('a'), reply, error, error]))).toBe(0);
    expect(newestOf(tasksOf([user('a'), reply, error, user('b')]))).toBe(2);
  });
});

describe('the day above a task', () => {
  const now = new Date(2026, 4, 6, 9).getTime();

  it('is today, yesterday or a date, by the days of the calendar', () => {
    expect(dayWords(new Date(2026, 4, 6, 0, 1).getTime(), now)).toBe('Today');
    expect(dayWords(new Date(2026, 4, 5, 23, 59).getTime(), now)).toBe('Yesterday');
    expect(dayWords(new Date(2026, 4, 4, 23, 59).getTime(), now)).toMatch(/4/);
    expect(dayWords(new Date(2025, 4, 4).getTime(), now)).toMatch(/2025/);
  });

  it('is said once for each day, and never guessed', () => {
    const before = new Date(2026, 4, 5, 9).getTime();
    const tasks = tasksOf([user('a', before), user('b', before), user('c'), user('d', now)]);
    expect(daysOf(tasks, now)).toEqual(['Yesterday', undefined, undefined, 'Today']);
  });
});
