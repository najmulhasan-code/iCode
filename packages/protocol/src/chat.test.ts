import { describe, expect, it } from 'vitest';
import {
  MAX_CHANGE_CHARS,
  MAX_CHANGE_PATH,
  MAX_LIVE_OUTPUT_CHARS,
  MAX_TOOL_WORDS,
  MAX_WRITING_TAIL_CHARS,
  MAX_RULE_FILES,
  MAX_UNDONE_FILES,
  isChatApprovalParams,
  isChatCommandApprovalParams,
  wholeCommand,
  MAX_APPROVE_SAID,
  isChatApproveParams,
  isChatCloseParams,
  isChatUndoFilesParams,
  isChatTurnFileParams,
  isChatTurnFileResult,
  isChatTurnReviewResult,
  isChatUndoFilesResult,
  isChatUndoParams,
  isChatUndoResult,
  isChatThinkingParams,
  isChatSavedParams,
  isChatToolParams,
  isProposedChange,
  isRulesInUse,
  wholeChange,
  readChangedByTurn,
  readRequestTiming,
  readEffort,
  readWaitedMs,
} from './chat.js';

describe('isChatSavedParams', () => {
  it('takes a request id and the id of a saved chat, and nothing else', () => {
    const chatId = 'a'.repeat(32);
    expect(isChatSavedParams({ requestId: 3, chatId })).toBe(true);
    expect(isChatSavedParams({ requestId: 'r', chatId })).toBe(true);
    expect(isChatSavedParams({ requestId: 3, chatId: 'A'.repeat(32) })).toBe(false);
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
    [{ effort: 'low' }, undefined],
    [{ effort: 'High' }, undefined],
    [{ effort: 2 }, undefined],
    ['effort', undefined],
    [null, undefined],
  ])('reads Medium and High, and nothing else', (params, effort) => {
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

describe('isProposedChange', () => {
  const edit = {
    kind: 'edit',
    root: '/work',
    path: 'src/a.ts',
    line: 2,
    before: ['one'],
    removed: ['two'],
    added: ['2'],
    after: ['three'],
    undoable: true,
    guarded: false,
  };
  const create = { ...edit, kind: 'create', line: 1, before: [], removed: [], after: [] };

  it.each([
    ['an edit', edit],
    ['an edit that only takes lines away', { ...edit, added: [] }],
    ['an edit that only adds lines', { ...edit, removed: [] }],
    ['an edit without lines around it', { ...edit, before: [], after: [] }],
    ['a new file', create],
    ['a change that cannot be undone', { ...edit, undoable: false }],
    ['lines that are empty', { ...edit, added: ['', ''] }],
  ])('accepts %s', (_name, value) => {
    expect(isProposedChange(value)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['a list', []],
    ['a kind that is not known', { ...edit, kind: 'delete' }],
    ['no folder', { ...edit, root: '' }],
    ['no path', { ...edit, path: '' }],
    ['a path of several lines', { ...edit, path: 'a\nb' }],
    ['a line number below one', { ...edit, line: 0 }],
    ['a line number that is no whole number', { ...edit, line: 1.5 }],
    ['no word on undo', { ...edit, undoable: undefined }],
    ['no word on whether it is guarded', { ...edit, guarded: undefined }],
    ['a word on that which is no yes or no', { ...edit, guarded: 'yes' }],
    ['lines that are no list', { ...edit, removed: 'two' }],
    ['a line that is no text', { ...edit, added: [2] }],
    ['a line with a line end in it', { ...edit, added: ['a\nb'] }],
    ['a line with a carriage return in it', { ...edit, removed: ['a\r'] }],
    ['a change that changes nothing', { ...edit, removed: [], added: [] }],
    ['a new file that takes lines away', { ...create, removed: ['x'] }],
    ['more lines around it than may be', { ...edit, before: ['a', 'b', 'c', 'd'] }],
    ['more text than a change may hold', { ...edit, added: ['x'.repeat(MAX_CHANGE_CHARS)] }],
  ])('rejects %s', (_name, value) => {
    expect(isProposedChange(value)).toBe(false);
  });

  it('accepts a question about a change, and rejects one that is not whole', () => {
    const question = {
      requestId: 3,
      call: 0,
      approval: 'a'.repeat(32),
      name: 'edit_file',
      change: edit,
      mustAsk: true,
    };

    expect(isChatApprovalParams(question)).toBe(true);
    expect(isChatApprovalParams({ ...question, mustAsk: false })).toBe(true);
    expect(isChatApprovalParams({ ...question, mustAsk: undefined })).toBe(false);
    expect(isChatApprovalParams({ ...question, mustAsk: 'no' })).toBe(false);
    expect(isChatApprovalParams({ ...question, approval: 'A'.repeat(32) })).toBe(false);
    expect(isChatApprovalParams({ ...question, approval: 'a'.repeat(31) })).toBe(false);
    expect(isChatApprovalParams({ ...question, name: 'edit file' })).toBe(false);
    expect(isChatApprovalParams({ ...question, call: -1 })).toBe(false);
    expect(isChatApprovalParams({ ...question, change: { ...edit, added: [7] } })).toBe(false);
    expect(isChatApprovalParams({ ...question, requestId: {} })).toBe(false);
  });

  it.each(['accept', 'refuse', 'unsaved'])('accepts the answer %s', (decision) => {
    expect(isChatApproveParams({ approval: 'a'.repeat(32), decision })).toBe(true);
  });

  it.each([
    ['a decision that is not known', { approval: 'a'.repeat(32), decision: 'yes' }],
    [
      'a decision that is a name every object has',
      { approval: 'a'.repeat(32), decision: 'toString' },
    ],
    ['no decision', { approval: 'a'.repeat(32) }],
    ['a name that is no name of a change', { approval: 'constructor', decision: 'accept' }],
    ['nothing', undefined],
  ])('rejects %s', (_name, value) => {
    expect(isChatApproveParams(value)).toBe(false);
  });

  it('takes what the person said with it, up to its most characters, and only as text', () => {
    const answer = { approval: 'a'.repeat(32), decision: 'refuse' };
    expect(isChatApproveParams({ ...answer, said: 'not now' })).toBe(true);
    expect(isChatApproveParams({ ...answer, said: 'x'.repeat(MAX_APPROVE_SAID) })).toBe(true);
    expect(isChatApproveParams({ ...answer, said: 'x'.repeat(MAX_APPROVE_SAID + 1) })).toBe(false);
    expect(isChatApproveParams({ ...answer, said: 7 })).toBe(false);
  });
});

describe('a change as it is sent on', () => {
  const edit = {
    kind: 'edit',
    root: '/work',
    path: 'src/a.ts',
    line: 2,
    before: ['one'],
    removed: ['two'],
    added: ['2'],
    after: ['three'],
    undoable: true,
    guarded: false,
  };
  const create = { ...edit, kind: 'create', line: 1, before: [], removed: [], after: [] };

  it.each([
    ['a path that leads up', { ...edit, path: '../a.ts' }],
    ['a path that leads up in the middle', { ...edit, path: 'src/../../a.ts' }],
    ['a path from the top', { ...edit, path: '/etc/passwd' }],
    ['a path with a drive', { ...edit, path: 'C:/a.ts' }],
    ['a path with a backward slash', { ...edit, path: 'src\\a.ts' }],
    ['a path with nothing between two slashes', { ...edit, path: 'src//a.ts' }],
    ['a path with a NUL', { ...edit, path: 'a\0.ts' }],
    ['a path longer than a path may be', { ...edit, path: 'x'.repeat(MAX_CHANGE_PATH + 1) }],
    ['a folder longer than a path may be', { ...edit, root: 'x'.repeat(MAX_CHANGE_PATH + 1) }],
    ['a folder of several lines', { ...edit, root: '/a\nb' }],
    ['a line number beyond what is counted safely', { ...edit, line: 2 ** 53 }],
    ['a new file that does not start at its first line', { ...create, line: 7 }],
    ['a new file with lines around it', { ...create, before: ['x'] }],
    [
      'a list of lines with a gap',
      { ...edit, added: Object.assign(new Array<string>(2), { 1: 'x' }) },
    ],
  ])('is none when it has %s', (_name, value) => {
    expect(isProposedChange(value)).toBe(false);
    expect(wholeChange(value)).toBeUndefined();
  });

  it('may be as large as a change may be, and no larger', () => {
    const most = {
      ...edit,
      before: [],
      after: [],
      removed: [],
      added: ['x'.repeat(MAX_CHANGE_CHARS - 1)],
    };

    expect(isProposedChange(most)).toBe(true);
    expect(isProposedChange({ ...most, added: ['x'.repeat(MAX_CHANGE_CHARS)] })).toBe(false);
  });

  it('holds nothing but what a change holds, in lists of its own', () => {
    const given = { ...edit, secret: 'not for the client', added: ['2'] };

    const sent = wholeChange(given);
    given.added.push('added afterwards');

    expect(sent).toStrictEqual(edit);
    expect(sent?.added).toEqual(['2']);
  });

  it('is what was checked, also for a value that would word itself otherwise', () => {
    const given = {
      ...edit,
      toJSON: () => ({ ...edit, path: 'other.ts', added: ['something else'] }),
    };

    expect(JSON.parse(JSON.stringify(wholeChange(given)))).toStrictEqual(edit);
  });
});

describe('a request to take a turn back', () => {
  const file = { root: '/work', path: 'src/a.ts' };

  it.each([
    ['a number as the turn', { conversationId: 'c1', requestId: 3, checkpoint: 'k1', unsaved: [] }],
    [
      'a text as the turn',
      { conversationId: 'c1', requestId: 'r3', checkpoint: 'k1', unsaved: [] },
    ],
    [
      'files that are not saved',
      { conversationId: 'c1', requestId: 3, checkpoint: 'k1', unsaved: [file] },
    ],
  ])('is whole with %s', (_, params) => {
    expect(isChatUndoParams(params)).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['no conversation', { requestId: 3, checkpoint: 'k1', unsaved: [] }],
    ['an empty conversation', { conversationId: '', requestId: 3, checkpoint: 'k1', unsaved: [] }],
    ['no turn', { conversationId: 'c1', checkpoint: 'k1', unsaved: [] }],
    ['a turn that is no id', { conversationId: 'c1', requestId: null, unsaved: [] }],
    ['a turn that is no number', { conversationId: 'c1', requestId: Number.NaN, unsaved: [] }],
    // Never asked for without having looked which files are not saved.
    ['no word about what is not saved', { conversationId: 'c1', requestId: 3, checkpoint: 'k1' }],
    ['no name of the list that was looked at', { conversationId: 'c1', requestId: 3, unsaved: [] }],
    [
      'an empty name of the list',
      { conversationId: 'c1', requestId: 3, checkpoint: '', unsaved: [] },
    ],
    [
      'a name of the list that is too long',
      { conversationId: 'c1', requestId: 3, checkpoint: 'k'.repeat(65), unsaved: [] },
    ],
    [
      'what is not saved as no list',
      { conversationId: 'c1', requestId: 3, checkpoint: 'k1', unsaved: file },
    ],
    [
      'a file without a folder',
      { conversationId: 'c1', requestId: 3, checkpoint: 'k1', unsaved: [{ path: 'a' }] },
    ],
    [
      'a file whose path leaves the folder',
      {
        conversationId: 'c1',
        requestId: 3,
        checkpoint: 'k1',
        unsaved: [{ root: '/work', path: '../a' }],
      },
    ],
    [
      'a gap in the list',
      { conversationId: 'c1', requestId: 3, checkpoint: 'k1', unsaved: new Array<unknown>(1) },
    ],
    [
      'more files than a turn is answered with',
      {
        conversationId: 'c1',
        requestId: 3,
        unsaved: new Array<unknown>(MAX_UNDONE_FILES + 1).fill(file),
      },
    ],
  ])('is not whole with %s', (_, params) => {
    expect(isChatUndoParams(params)).toBe(false);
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

describe('asking which files are kept of a turn', () => {
  it('names a conversation and a turn, and nothing else is needed', () => {
    expect(isChatUndoFilesParams({ conversationId: 'c1', requestId: 3 })).toBe(true);
    expect(isChatUndoFilesParams({ conversationId: 'c1', requestId: 'r3' })).toBe(true);
    expect(isChatUndoFilesParams({ conversationId: 'c1' })).toBe(false);
    expect(isChatUndoFilesParams({ requestId: 3 })).toBe(false);
    expect(isChatUndoFilesParams(undefined)).toBe(false);
  });

  it('is reviewed with each file as it was before and is now', () => {
    const file = {
      root: '/work',
      path: 'src/a.ts',
      before: { state: 'file', size: 4, text: true },
      now: { state: 'absent' },
    };
    const result = { checkpoint: 'k1', files: [file], more: 0 };
    expect(isChatTurnReviewResult(result)).toBe(true);
    expect(
      isChatTurnReviewResult({
        ...result,
        files: [{ ...file, before: { state: 'unavailable', why: 'too large' } }],
      }),
    ).toBe(true);
    // Each side has only its own way of being missing.
    expect(
      isChatTurnReviewResult({
        ...result,
        files: [{ ...file, now: { state: 'unavailable', why: 'x' } }],
      }),
    ).toBe(false);
    expect(
      isChatTurnReviewResult({ ...result, files: [{ ...file, before: { state: 'file' } }] }),
    ).toBe(false);
    expect(isChatTurnReviewResult({ ...result, more: -1 })).toBe(false);
    const turn = { conversationId: 'c1', requestId: 3, checkpoint: 'k1' };
    expect(isChatTurnFileParams({ ...turn, root: '/work', path: 'src/a.ts' })).toBe(true);
    expect(isChatTurnFileParams({ ...turn, root: '/work', path: '../a.ts' })).toBe(false);
    expect(isChatTurnFileParams({ ...turn, path: 'src/a.ts' })).toBe(false);
    expect(isChatTurnFileResult({ content: 'b25lCg==' })).toBe(true);
    expect(isChatTurnFileResult({ content: 'not base64!' })).toBe(false);
  });

  it('is answered with the files, each by its folder and its path', () => {
    const file = { root: '/work', path: 'src/a.ts' };
    const checkpoint = 'k1';
    expect(isChatUndoFilesResult({ checkpoint, files: [file] })).toBe(true);
    expect(isChatUndoFilesResult({ checkpoint, files: [] })).toBe(true);
    expect(isChatUndoFilesResult({ files: [file] })).toBe(false);
    expect(isChatUndoFilesResult({ checkpoint: '', files: [file] })).toBe(false);
    expect(isChatUndoFilesResult({ checkpoint })).toBe(false);
    expect(isChatUndoFilesResult({ checkpoint, files: [{ root: '', path: 'src/a.ts' }] })).toBe(
      false,
    );
    expect(
      isChatUndoFilesResult({ checkpoint, files: [{ root: '/work', path: '/src/a.ts' }] }),
    ).toBe(false);
    expect(isChatUndoFilesResult({ checkpoint, files: [file, 'src/b.ts'] })).toBe(false);
  });
});

describe('the answer about a turn that was taken back', () => {
  const restored = { root: '/work', path: 'src/a.ts', state: 'restored' };
  const left = { root: '/work', path: 'src/b.ts', state: 'left', why: 'it was changed' };

  it('names each file with what became of it', () => {
    expect(isChatUndoResult({ files: [restored, left], again: false })).toBe(true);
    expect(isChatUndoResult({ files: [{ ...restored, state: 'removed' }], again: true })).toBe(
      true,
    );
    expect(isChatUndoResult({ files: [], again: false })).toBe(true);
  });

  it.each([
    ['nothing', undefined],
    ['no list', { again: false }],
    ['no word about asking again', { files: [] }],
    ['a state that is none', { files: [{ ...restored, state: 'gone' }], again: false }],
    ['a path that leads out', { files: [{ ...restored, path: '../a.ts' }], again: false }],
    ['a path from the root of the disk', { files: [{ ...restored, path: '/a.ts' }], again: false }],
    ['no folder', { files: [{ ...restored, root: '' }], again: false }],
    ['a file left without a reason', { files: [{ ...left, why: undefined }], again: false }],
    ['a reason for a file put back', { files: [{ ...restored, why: 'x' }], again: false }],
    ['a reason that is no text', { files: [{ ...left, why: 7 }], again: false }],
    [
      'a gap in the list',
      { files: Object.assign(new Array<unknown>(2), { 1: restored }), again: false },
    ],
  ])('is not taken with %s', (_, result) => {
    expect(isChatUndoResult(result)).toBe(false);
  });
});

describe('a question about a command', () => {
  const command = {
    kind: 'command',
    command: 'npm test',
    root: '/work',
    toAllow: [['npm', 'test']],
  };
  const question = {
    requestId: 3,
    call: 0,
    approval: '0123456789abcdef0123456789abcdef',
    name: 'run_command',
    command,
    mustAsk: false,
  };

  it('is whole with a command, a folder and the parts to allow', () => {
    expect(isChatCommandApprovalParams(question)).toBe(true);
    expect(isChatCommandApprovalParams({ ...question, command: { ...command, toAllow: [] } })).toBe(
      true,
    );
    // It is no question about a change, and a change is none about a command.
    expect(isChatApprovalParams(question)).toBe(false);
  });

  it('must wait for the person when nothing of it can be allowed for good', () => {
    const never = { kind: command.kind, command: command.command, root: command.root };
    expect(isChatCommandApprovalParams({ ...question, command: never, mustAsk: true })).toBe(true);
    expect(isChatCommandApprovalParams({ ...question, command: never, mustAsk: false })).toBe(
      false,
    );
  });

  it.each([
    ['an empty command', { ...command, command: ' ' }],
    ['a command that is too long', { ...command, command: 'a'.repeat(8001) }],
    ['a command with a zero byte', { ...command, command: 'ls\0' }],
    ['no folder', { ...command, root: '' }],
    ['a folder over two lines', { ...command, root: '/a\n/b' }],
    ['another kind', { ...command, kind: 'edit' }],
    ['a part without words', { ...command, toAllow: [[]] }],
    ['a part with a word that is no text', { ...command, toAllow: [['npm', 7]] }],
    ['a part with a word over two lines', { ...command, toAllow: [['npm', 'a\nb']] }],
    ['parts that are no list', { ...command, toAllow: 'npm test' }],
    ['a background mark that is not true', { ...command, toAllow: undefined, background: false }],
    ['parts to allow for one that keeps running', { ...command, background: true }],
    ['a mark of ordinary work that is not true', { ...command, ordinary: false }],
    [
      'a mark of ordinary work for one that keeps running',
      { ...command, toAllow: undefined, background: true, ordinary: true },
    ],
  ])('is not taken with %s', (_, broken) => {
    expect(isChatCommandApprovalParams({ ...question, command: broken })).toBe(false);
    expect(wholeCommand(broken)).toBeUndefined();
  });

  it('may hold what the model asks with: one line of a bounded length, and only text', () => {
    const asked = { ...command, question: 'OK if I run the tests?' };
    expect(isChatCommandApprovalParams({ ...question, command: asked })).toBe(true);
    expect(wholeCommand({ ...asked, more: 'x' })).toStrictEqual(asked);
    for (const broken of ['', ' ', 'one\ntwo', 'one\u2028two', 'a'.repeat(301), 7, null]) {
      expect(wholeCommand({ ...command, question: broken })).toBeUndefined();
    }
  });

  it('is copied with nothing but what a command holds', () => {
    expect(wholeCommand({ ...command, more: 'x' })).toStrictEqual(command);
  });

  it('may be marked as ordinary work, with or without parts to allow', () => {
    const ordinary = { ...command, ordinary: true };
    // One of too many parts to be allowed for good is still ordinary work.
    const whole = {
      kind: command.kind,
      command: command.command,
      root: command.root,
      ordinary: true,
    };

    expect(isChatCommandApprovalParams({ ...question, command: ordinary })).toBe(true);
    expect(wholeCommand(ordinary)).toStrictEqual(ordinary);
    expect(isChatCommandApprovalParams({ ...question, command: whole, mustAsk: true })).toBe(true);
    expect(wholeCommand(whole)).toStrictEqual(whole);
  });

  it('may keep running, and is then never allowed for good', () => {
    const running = {
      kind: command.kind,
      command: command.command,
      root: command.root,
      background: true,
    };

    expect(isChatCommandApprovalParams({ ...question, command: running, mustAsk: true })).toBe(
      true,
    );
    expect(wholeCommand({ ...running, more: 'x' })).toStrictEqual(running);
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
  it('takes a count of files, and the word that earlier turns are given up', () => {
    expect(readChangedByTurn({ files: 3 })).toEqual({ files: 3 });
    expect(readChangedByTurn({ files: 1, only: true, more: 'x' })).toEqual({
      files: 1,
      only: true,
    });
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
      { files: 1, only: false },
      { files: 1, only: 'yes' },
    ]) {
      expect(readChangedByTurn(value)).toBeUndefined();
    }
  });
});

describe('a file of which it is not known that the turn changed it', () => {
  it('is marked in the answer about the files of a turn, and asked for in so many words', () => {
    const file = { root: '/work', path: 'a.ts' };

    expect(
      isChatUndoFilesResult({ checkpoint: 'x', files: [{ ...file, uncertain: true }, file] }),
    ).toBe(true);
    expect(isChatUndoFilesResult({ checkpoint: 'x', files: [{ ...file, uncertain: false }] })).toBe(
      false,
    );
    const params = { conversationId: 'c', requestId: 1, checkpoint: 'x', unsaved: [] };
    expect(isChatUndoParams({ ...params, uncertain: true })).toBe(true);
    expect(isChatUndoParams({ ...params, uncertain: 'yes' })).toBe(false);
    expect(isChatUndoParams({ ...params, uncertain: false })).toBe(false);
  });
});

describe('the project rules a turn told', () => {
  const file = { root: '/work/app', path: 'AGENTS.md' };

  it('takes the files, the unread ones, and the marks', () => {
    expect(isRulesInUse({ files: [file] })).toBe(true);
    expect(isRulesInUse({ files: [], unread: [file], cut: true, changed: true })).toBe(true);
    expect(isRulesInUse({ files: [], nested: [{ ...file, path: 'web/AGENTS.md' }] })).toBe(true);
    expect(isRulesInUse({ files: [], nested: [{ ...file, uncertain: true }] })).toBe(false);
  });

  it('refuses what is not of that shape, or names too many files', () => {
    expect(isRulesInUse(undefined)).toBe(false);
    expect(isRulesInUse({})).toBe(false);
    expect(isRulesInUse({ files: [{ root: '', path: 'AGENTS.md' }] })).toBe(false);
    expect(isRulesInUse({ files: [{ ...file, uncertain: true }] })).toBe(false);
    expect(isRulesInUse({ files: [file], cut: false })).toBe(false);
    expect(isRulesInUse({ files: [file], unread: 'x' })).toBe(false);
    expect(isRulesInUse({ files: Array.from({ length: MAX_RULE_FILES + 1 }, () => file) })).toBe(
      false,
    );
  });
});
