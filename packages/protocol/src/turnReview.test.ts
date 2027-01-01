import { describe, expect, it } from 'vitest';
import {
  MAX_SHOWN_LINES,
  isChatTurnFileParams,
  isChatTurnFileResult,
  isChatTurnLinesResult,
  isChatTurnParams,
  isChatTurnReviewResult,
} from './turnReview.js';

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
