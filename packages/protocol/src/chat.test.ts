import { describe, expect, it } from 'vitest';
import {
  MAX_LIVE_OUTPUT_CHARS,
  MAX_TOOL_WORDS,
  MAX_WRITING_TAIL_CHARS,
  MAX_RULE_FILES,
  MAX_NAMED_FILES,
  isChatCloseParams,
  MAX_SHOWN_LINES,
  isChatTurnFileParams,
  isChatTurnFileResult,
  isChatTurnLinesResult,
  isChatTurnParams,
  isChatTurnReviewResult,
  isChatThinkingParams,
  isChatSavedParams,
  isChatToolParams,
  isRulesInUse,
  readChangedByTurn,
  readRequestTiming,
  readEffort,
  readWaitedMs,
} from './chat.js';
import { MAX_UNDONE_FILES } from './turnFiles.js';

describe('isChatSavedParams', () => {
  it('takes a request id and the id of a saved chat, and nothing else', () => {
    const chatId = '2026-01-02-0304-abcd';
    expect(isChatSavedParams({ requestId: 3, chatId })).toBe(true);
    expect(isChatSavedParams({ requestId: 'r', chatId })).toBe(true);
    expect(isChatSavedParams({ requestId: 3, chatId: chatId.toUpperCase() })).toBe(false);
    expect(isChatSavedParams({ chatId })).toBe(false);
    expect(isChatSavedParams(null)).toBe(false);
  });
});

describe('isChatToolParams', () => {
  const start = { requestId: 3, call: 0, step: 'start', name: 'read_file' };
  const end = { requestId: 3, call: 0, step: 'end', name: 'read_file', state: 'succeeded' };

  it.each([
    ['a start', start],
    ['a start with a target', { ...start, target: 'src/a.ts' }],
    ['an end', end],
    ['an end with a summary', { ...end, summary: 'lines 1 to 3 of 3' }],
    ['an end that was refused', { ...end, state: 'refused' }],
    ['what a running command wrote', { ...start, step: 'output', output: 'one\ntwo\n' }],
    ['a request the model began to write', { ...start, step: 'writing' }],
    ['a request being written', { ...start, step: 'writing', target: 'src/a.ts', lines: 240 }],
    [
      'the last lines of a file being written',
      { ...start, step: 'writing', target: 'src/a.ts', lines: 9, tail: 'one\ntwo' },
    ],
    ['a request written whole', { ...start, step: 'writing', written: true }],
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
    ['output so far without its text', { ...start, step: 'output' }],
    ['lines written that are no count', { ...start, step: 'writing', lines: 1.5 }],
    ['last lines written that are no text', { ...start, step: 'writing', tail: ['one'] }],
    [
      'last lines written that are too long',
      { ...start, step: 'writing', tail: 'x'.repeat(MAX_WRITING_TAIL_CHARS + 1) },
    ],
    ['a request said not to be written whole', { ...start, step: 'writing', written: false }],
    [
      'a request being written with a target of several lines',
      { ...start, step: 'writing', target: 'a\nb' },
    ],
    [
      'output so far that is too long',
      { ...start, step: 'output', output: 'x'.repeat(MAX_LIVE_OUTPUT_CHARS + 1) },
    ],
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

describe('readEffort', () => {
  it.each([
    [{ conversationId: 'c', text: 'hi', effort: 'medium' }, 'medium'],
    [{ conversationId: 'c', text: 'hi', effort: 'high' }, 'high'],
    [{ conversationId: 'c', text: 'hi' }, undefined],
    [{ effort: 'low' }, 'low'],
    [{ effort: 'xhigh' }, 'xhigh'],
    [{ effort: 'max' }, 'max'],
    [{ effort: 'none' }, undefined],
    [{ effort: 'High' }, undefined],
    [{ effort: 2 }, undefined],
    ['effort', undefined],
    [null, undefined],
  ])('reads the levels, and nothing else', (params, effort) => {
    expect(readEffort(params)).toBe(effort);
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

describe('closing a conversation', () => {
  it('takes a conversation to close, and nothing else', () => {
    expect(isChatCloseParams({ conversationId: 'c1' })).toBe(true);
    expect(isChatCloseParams({ conversationId: '' })).toBe(false);
    expect(isChatCloseParams({})).toBe(false);
    expect(isChatCloseParams(undefined)).toBe(false);
  });
});

describe('what a command wrote, told with the end of its tool', () => {
  const end = { requestId: 3, call: 0, step: 'end', name: 'run_command', state: 'succeeded' };

  it('is text of many lines, within its bound', () => {
    expect(isChatToolParams({ ...end, output: 'one\ntwo\n' })).toBe(true);
    expect(isChatToolParams({ ...end, output: 'a'.repeat(32_000) })).toBe(true);
    expect(isChatToolParams({ ...end, output: 'a'.repeat(32_001) })).toBe(false);
    expect(isChatToolParams({ ...end, output: 7 })).toBe(false);
  });
});

describe('readChangedByTurn', () => {
  it('takes a count of files, and the names of a few of them', () => {
    const named = [{ root: '/work', path: 'a.ts' }];
    expect(readChangedByTurn({ files: 3 })).toEqual({ files: 3 });
    expect(readChangedByTurn({ files: 2, named, more: 'x' })).toStrictEqual({ files: 2, named });
    expect(readChangedByTurn({ files: MAX_UNDONE_FILES })).toEqual({ files: MAX_UNDONE_FILES });
  });

  it('takes nothing that is not whole', () => {
    for (const value of [
      undefined,
      null,
      3,
      {},
      { files: 0 },
      { files: -1 },
      { files: 1.5 },
      { files: '1' },
      { files: MAX_UNDONE_FILES + 1 },
      { files: 1, named: 'a.ts' },
      { files: 1, named: [{ root: '/work', path: '../a.ts' }] },
      // More names than files, and more than are ever named.
      { files: 1, named: ['a', 'b'].map((path) => ({ root: '/work', path })) },
      {
        files: 9,
        named: Array.from({ length: MAX_NAMED_FILES + 1 }, () => ({ root: '/work', path: 'a' })),
      },
    ]) {
      expect(readChangedByTurn(value)).toBeUndefined();
    }
  });
});

describe('the project rules a turn told', () => {
  const file = { root: '/work/app', path: 'AGENTS.md' };

  it('takes the files, the unread ones, and the marks', () => {
    expect(isRulesInUse({ files: [file] })).toBe(true);
    expect(isRulesInUse({ files: [], unread: [file], cut: true, changed: true })).toBe(true);
    expect(isRulesInUse({ files: [], nested: [{ ...file, path: 'web/AGENTS.md' }] })).toBe(true);
  });

  it('refuses what is not of that shape, or names too many files', () => {
    expect(isRulesInUse(undefined)).toBe(false);
    expect(isRulesInUse({})).toBe(false);
    expect(isRulesInUse({ files: [{ root: '', path: 'AGENTS.md' }] })).toBe(false);
    expect(isRulesInUse({ files: [file], cut: false })).toBe(false);
    expect(isRulesInUse({ files: [file], unread: 'x' })).toBe(false);
    expect(isRulesInUse({ files: Array.from({ length: MAX_RULE_FILES + 1 }, () => file) })).toBe(
      false,
    );
  });
});

describe('showing what a turn changed', () => {
  const turn = { conversationId: 'c1', requestId: 3 };
  const file = {
    root: '/work',
    path: 'src/a.ts',
    change: 'edited',
    lines: { added: 2, removed: 1 },
    before: { state: 'file', size: 4, text: true },
    now: { state: 'absent' },
  };
  const line = { kind: 'added', number: 2, text: '' };

  it('names a conversation and a turn, and one file by its folder and path', () => {
    expect(isChatTurnParams(turn)).toBe(true);
    expect(isChatTurnParams({ ...turn, requestId: 'r3' })).toBe(true);
    expect(isChatTurnParams({ conversationId: 'c1' })).toBe(false);
    expect(isChatTurnParams({ requestId: 3 })).toBe(false);
    expect(isChatTurnParams(undefined)).toBe(false);
    expect(isChatTurnFileParams({ ...turn, root: '/work', path: 'src/a.ts' })).toBe(true);
    expect(isChatTurnFileParams({ ...turn, root: '/work', path: '../a.ts' })).toBe(false);
    expect(isChatTurnFileParams({ ...turn, path: 'src/a.ts' })).toBe(false);
  });

  it('is answered with what became of each file', () => {
    const result = { files: [file], more: 0 };
    expect(isChatTurnReviewResult(result)).toBe(true);
    const of = (changed: object) =>
      isChatTurnReviewResult({ ...result, files: [{ ...file, ...changed }] });
    expect(of({ lines: undefined, before: { state: 'unavailable', why: 'too large' } })).toBe(true);
    // Each side has only its own way of being missing.
    expect(of({ now: { state: 'unavailable', why: 'x' } })).toBe(false);
    expect(of({ before: { state: 'file' } })).toBe(false);
    expect(of({ change: 'renamed' })).toBe(false);
    expect(of({ lines: { added: 1 } })).toBe(false);
    expect(isChatTurnReviewResult({ ...result, more: -1 })).toBe(false);
  });

  it('is answered with the content of a file, or with its changed lines', () => {
    expect(isChatTurnFileResult({ content: 'b25lCg==' })).toBe(true);
    expect(isChatTurnFileResult({ content: 'not base64!' })).toBe(false);
    const lines = { added: 1, removed: 0, parts: [[line]] };
    expect(isChatTurnLinesResult(lines)).toBe(true);
    expect(isChatTurnLinesResult({ ...lines, cut: true })).toBe(true);
    expect(isChatTurnLinesResult({ ...lines, cut: false })).toBe(false);
    expect(isChatTurnLinesResult({ ...lines, parts: [[{ ...line, number: 0 }]] })).toBe(false);
    expect(
      isChatTurnLinesResult({
        ...lines,
        parts: [Array.from({ length: MAX_SHOWN_LINES + 1 }, () => line)],
      }),
    ).toBe(false);
  });
});
