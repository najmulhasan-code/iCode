import { describe, expect, it } from 'vitest';
import {
  MAX_DRAWING_PROBLEM,
  isChatDrawingsParams,
  isChatDrawnParams,
  isChatRedrawnParams,
} from './drawings.js';

const drawing = { kind: 'mermaid', text: 'flowchart TD\n A --> B' };

describe('the drawings of a reply', () => {
  it('are asked about with a name for the question and at least one of them', () => {
    const asked = { requestId: 1, check: 'c', drawings: [drawing] };

    expect(isChatDrawingsParams(asked)).toBe(true);
    expect(isChatDrawingsParams({ ...asked, drawings: [] })).toBe(false);
    expect(isChatDrawingsParams({ ...asked, drawings: [{ kind: 'svg', text: '' }] })).toBe(false);
    expect(isChatDrawingsParams({ ...asked, check: undefined })).toBe(false);
  });

  it('are answered with what is wrong, or with nothing when all were drawn', () => {
    const said = (problem: object) => isChatDrawnParams({ check: 'c', problems: [problem] });

    expect(isChatDrawnParams({ check: 'c', problems: [] })).toBe(true);
    expect(said({ drawing: 0, problem: 'no such arrow', line: 2 })).toBe(true);
    expect(said({ drawing: 0, problem: 'no such arrow' })).toBe(true);
    expect(isChatDrawnParams({ check: 'c' })).toBe(false);
  });

  it.each([
    ['no drawing', { problem: 'wrong' }],
    ['a place that is none', { drawing: -1, problem: 'wrong' }],
    ['no words', { drawing: 0, problem: ' ' }],
    ['too many words', { drawing: 0, problem: 'x'.repeat(MAX_DRAWING_PROBLEM + 1) }],
    ['a line before the first', { drawing: 0, problem: 'wrong', line: 0 }],
  ])('are not answered with a problem that has %s', (_, problem) => {
    expect(isChatDrawnParams({ check: 'c', problems: [problem] })).toBe(false);
  });

  it('are told as corrected with the drawing before and after', () => {
    const told = { requestId: 1, was: drawing, now: { kind: 'picture', text: '<svg/>' } };

    expect(isChatRedrawnParams(told)).toBe(true);
    expect(isChatRedrawnParams({ ...told, now: undefined })).toBe(false);
  });
});
