import { describe, expect, it } from 'vitest';
import {
  MAX_TOOL_WORDS,
  isChatThinkingParams,
  isChatToolParams,
  readRequestTiming,
  readWaitedMs,
} from './chat.js';

describe('isChatToolParams', () => {
  const start = { requestId: 3, call: 0, step: 'start', name: 'read_file' };
  const end = { requestId: 3, call: 0, step: 'end', name: 'read_file', state: 'succeeded' };

  it.each([
    ['a start', start],
    ['a start with a target', { ...start, target: 'src/a.ts' }],
    ['an end', end],
    ['an end with a summary', { ...end, summary: 'lines 1 to 3 of 3' }],
    ['an end that was refused', { ...end, state: 'refused' }],
  ])('accepts %s', (_name, value) => {
    expect(isChatToolParams(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['no request', { call: 0, step: 'start', name: 'read_file' }],
    ['a call that is no count', { ...start, call: -1 }],
    ['a name that is no name of a tool', { ...start, name: 'read file' }],
    ['a step that is not known', { ...start, step: 'middle' }],
    ['an end without a state', { ...start, step: 'end' }],
    ['a state that is not known', { ...end, state: 'done' }],
    ['a target that is no text', { ...start, target: 7 }],
    ['a target of several lines', { ...start, target: 'a\nb' }],
    ['a target that is too long', { ...start, target: 'x'.repeat(MAX_TOOL_WORDS + 1) }],
    ['a summary that is too long', { ...end, summary: 'x'.repeat(MAX_TOOL_WORDS + 1) }],
  ])('rejects %s', (_name, value) => {
    expect(isChatToolParams(value)).toBe(false);
  });
});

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
    // A longer wait than is believed is still told as a long one.
    [{ conversationId: 'c', text: 'hi', waitedMs: 600_001 }, 600_000],
    [{ conversationId: 'c', text: 'hi', waitedMs: 86_400_000 }, 600_000],
  ])('reads a wait that can be one', (params, waited) => {
    expect(readWaitedMs(params)).toBe(waited);
  });

  it.each([
    ['none', { conversationId: 'c', text: 'hi' }],
    ['a negative one', { waitedMs: -1 }],
    ['a fraction', { waitedMs: 1.5 }],
    ['text', { waitedMs: '2500' }],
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
  });

  it.each([
    ['a summary that is not text', { summary: 5, elapsedMs: 1 }],
    ['a time below zero', { summary: 'ok', elapsedMs: -1 }],
    ['a time longer than a week', { summary: 'ok', elapsedMs: 604_800_001 }],
    ['an entry that is nothing', null],
  ])('takes the thinking whole or not at all: none of it with %s', (_name, bad) => {
    const good = { summary: 'kept', elapsedMs: 3 };
    expect(readRequestTiming({ elapsedMs: 9, thinking: [good, bad, good] })).toEqual({
      elapsedMs: 9,
    });
  });

  it('reads no time longer than a week, for the request or for the end of a block', () => {
    expect(readRequestTiming({ elapsedMs: 604_800_000 })).toEqual({ elapsedMs: 604_800_000 });
    expect(readRequestTiming({ elapsedMs: 604_800_001 })).toEqual({});
    expect(readRequestTiming({ elapsedMs: 9e15 })).toEqual({});
    const end = { requestId: 1, block: 0, step: 'end' };
    expect(isChatThinkingParams({ ...end, elapsedMs: 604_800_000 })).toBe(true);
    expect(isChatThinkingParams({ ...end, elapsedMs: 604_800_001 })).toBe(false);
  });
});
