import { expect, it } from 'vitest';
import { ownType } from './tabType';

it('gives a tab a type that no open tab has, and uses the one of a closed tab again', () => {
  expect(ownType('chat', [])).toBe('1.chat');
  expect(ownType('chat', ['1.chat', '2.chat'])).toBe('3.chat');
  expect(ownType('chat', ['2.chat', '3.chat'])).toBe('1.chat');
});
