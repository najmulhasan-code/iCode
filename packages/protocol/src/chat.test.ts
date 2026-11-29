import { describe, expect, it } from 'vitest';
import { isChatThinkingParams, readRequestTiming, readWaitedMs } from './chat.js';

describe('isChatThinkingParams', () => {
  it.each([
    ['a start', { requestId: 3, block: 0, step: 'start' }],
    ['an end', { requestId: 'a', block: 2, step: 'end', elapsedMs: 9000 }],
    ['an end that took no time', { requestId: 'a', block: 2, step: 'end', elapsedMs: 0 }],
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
    ['an end without its time', { requestId: 3, block: 0, step: 'end' }],
    ['an end with a negative time', { requestId: 3, block: 0, step: 'end', elapsedMs: -1 }],
    ['an end with a time that is text', { requestId: 3, block: 0, step: 'end', elapsedMs: '9' }],
  ])('refuses %s', (_name, value) => {
    expect(isChatThinkingParams(value)).toBe(false);
  });
});

describe('readWaitedMs', () => {
  it.each([
    [{ conversationId: 'c', text: 'hi', waitedMs: 0 }, 0],
    [{ conversationId: 'c', text: 'hi', waitedMs: 2500 }, 2500],
    [{ conversationId: 'c', text: 'hi', waitedMs: 600_000 }, 600_000],
  ])('reads a wait that can be one', (params, waited) => {
    expect(readWaitedMs(params)).toBe(waited);
  });

  it.each([
    ['none', { conversationId: 'c', text: 'hi' }],
    ['a negative one', { waitedMs: -1 }],
    ['a fraction', { waitedMs: 1.5 }],
    ['text', { waitedMs: '2500' }],
    ['one longer than ten minutes', { waitedMs: 600_001 }],
    ['not a number at all', { waitedMs: Number.NaN }],
    ['params that are not an object', 'waitedMs'],
  ])('counts %s as nothing', (_name, params) => {
    expect(readWaitedMs(params)).toBe(0);
  });
});

describe('readRequestTiming', () => {
  it('reads the time and the thinking, and nothing else', () => {
    expect(
      readRequestTiming({
        stopReason: 'end',
        elapsedMs: 14_000,
        thinking: [{ summary: 'Reading.', elapsedMs: 9000, extra: 'PRIVATE' }],
      }),
    ).toEqual({ elapsedMs: 14_000, thinking: [{ summary: 'Reading.', elapsedMs: 9000 }] });
  });

  it('leaves out what is missing or cannot be right', () => {
    expect(readRequestTiming(undefined)).toEqual({});
    expect(readRequestTiming('text')).toEqual({});
    expect(readRequestTiming({ elapsedMs: -5, thinking: 'none' })).toEqual({});
    expect(readRequestTiming({ elapsedMs: 5, thinking: [] })).toEqual({ elapsedMs: 5 });
    expect(
      readRequestTiming({
        thinking: [
          { summary: 5, elapsedMs: 1 },
          { summary: 'ok', elapsedMs: -1 },
          { summary: 'kept', elapsedMs: 3 },
          null,
        ],
      }),
    ).toEqual({ thinking: [{ summary: 'kept', elapsedMs: 3 }] });
  });
});
