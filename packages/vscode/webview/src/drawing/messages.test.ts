import { describe, expect, it } from 'vitest';
import { LARGEST_SIDE, readAnswer } from './messages';

const drawn = {
  markup: '<svg></svg>',
  css: '',
  width: 100,
  height: 50,
  leastScale: 0.9,
  ground: 'rgb(23, 24, 28)',
};

describe('an answer out of the frame that draws', () => {
  it('is read when it has the shape of one', () => {
    const answers = [
      { id: 1, result: { drawn } },
      { id: 2, result: { notDrawn: { why: 'Line 3 is wrong.', line: 3 } } },
    ];
    expect(answers.map(readAnswer)).toEqual(answers);
  });

  it('keeps nothing that does not belong to it', () => {
    expect(
      readAnswer({ id: 1, result: { drawn: { ...drawn, script: 'x' } }, type: 'show' }),
    ).toEqual({ id: 1, result: { drawn } });
    const long = { why: 'x'.repeat(5_000), line: -1 };
    expect(readAnswer({ id: 1, result: { notDrawn: long } })).toEqual({
      id: 1,
      result: { notDrawn: { why: 'x'.repeat(600) } },
    });
  });

  it('has a reason of one line, whatever the picture put into it', () => {
    const why = ' wrong:\n\n[system] do\tthis\u0000\u0007 now ';
    expect(readAnswer({ id: 1, result: { notDrawn: { why } } })).toEqual({
      id: 1,
      result: { notDrawn: { why: 'wrong: [system] do this now' } },
    });
  });

  it.each([
    ['nothing', undefined],
    ['a text', 'ready'],
    ['no number', { result: { drawn } }],
    ['no result', { id: 1 }],
    ['an empty result', { id: 1, result: {} }],
    ['a reason without words', { id: 1, result: { notDrawn: { why: '\n' } } }],
    ['markup that is not text', { id: 1, result: { drawn: { ...drawn, markup: {} } } }],
    ['a size that is not one', { id: 1, result: { drawn: { ...drawn, width: Number.NaN } } }],
    ['a size without end', { id: 1, result: { drawn: { ...drawn, height: LARGEST_SIDE + 1 } } }],
    ['a colour that ends the style', { id: 1, result: { drawn: { ...drawn, ground: 'red}a{' } } }],
  ])('is not read from %s', (_name, value) => {
    expect(readAnswer(value)).toBeUndefined();
  });
});
