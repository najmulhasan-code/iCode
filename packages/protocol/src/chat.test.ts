import { describe, expect, it } from 'vitest';
import { isChatThinkingParams } from './chat.js';

describe('isChatThinkingParams', () => {
  it.each([
    ['a start', { requestId: 3, block: 0, step: 'start' }],
    ['an end', { requestId: 'a', block: 2, step: 'end' }],
    ['a piece of text', { requestId: 3, block: 0, step: 'text', text: 'Reading.' }],
    ['an empty piece of text', { requestId: 3, block: 0, step: 'text', text: '' }],
  ])('accepts %s', (_name, value) => {
    expect(isChatThinkingParams(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['a list', []],
    ['no request', { block: 0, step: 'start' }],
    ['a request that is not an id', { requestId: {}, block: 0, step: 'start' }],
    ['no block', { requestId: 3, step: 'start' }],
    ['a negative block', { requestId: 3, block: -1, step: 'start' }],
    ['a block that is a fraction', { requestId: 3, block: 0.5, step: 'start' }],
    ['a block that is text', { requestId: 3, block: '0', step: 'start' }],
    ['an unknown step', { requestId: 3, block: 0, step: 'pause' }],
    ['text that is not text', { requestId: 3, block: 0, step: 'text', text: 5 }],
    ['a text step without text', { requestId: 3, block: 0, step: 'text' }],
  ])('refuses %s', (_name, value) => {
    expect(isChatThinkingParams(value)).toBe(false);
  });
});
