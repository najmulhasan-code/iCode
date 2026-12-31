import { describe, expect, it } from 'vitest';
import { codeBlocks, correctNote, notDrawnNote, withoutBlocks } from './drawings.js';

const read = (text: string) => codeBlocks(text).map((block) => [block.word, block.text]);

describe('the code blocks of a text', () => {
  it.each<[string, string, string[][]]>([
    ['between fences', 'a\n```mermaid\nx\n\ny\n```\nb', [['mermaid', 'x\n\ny']]],
    ['of tildes', '~~~picture\n<svg/>\n~~~', [['picture', '<svg/>']]],
    ['with words after the first', '```mermaid the flow\nx\n```', [['mermaid', 'x']]],
    ['without a word', '```\nx\n```', [['', 'x']]],
    ['with nothing inside', '```mermaid\n```', [['mermaid', '']]],
    ['that is not closed', 'a\n```mermaid\nx', [['mermaid', 'x']]],
    [
      'inside a longer fence, which is text',
      '````md\n```mermaid\nx\n```\n````',
      [['md', '```mermaid\nx\n```']],
    ],
    ['in a list', '1. a\n   ```mermaid\n   x\n     y\n   ```', [['mermaid', 'x\n  y']]],
    ['with other line ends', '```mermaid\r\nx\r\ny\r\n```\r\n', [['mermaid', 'x\ny']]],
    [
      'one after the other',
      '```a\n1\n```\n```b\n2\n```',
      [
        ['a', '1'],
        ['b', '2'],
      ],
    ],
    ['in a sentence, which are none', 'Write ```x``` here.', []],
  ])('are found %s', (_, text, blocks) => {
    expect(read(text)).toEqual(blocks);
  });

  it('are taken out of the text, with the words around them left', () => {
    const text = 'Here:\n\n```mermaid\nx\n```\n\nAnd code:\n\n```ts\ny\n```\n';
    const [drawing, code] = codeBlocks(text);

    expect(drawing && text.slice(drawing.start, drawing.end)).toBe('```mermaid\nx\n```');
    expect(withoutBlocks(text, drawing ? [drawing] : [])).toBe(
      'Here:\n\n\n\nAnd code:\n\n```ts\ny\n```',
    );
    expect(withoutBlocks(code ? text.slice(code.start) : '', codeBlocks('```ts\ny\n```'))).toBe('');
  });
});

describe('what the model is told of a drawing that failed', () => {
  const drawing = { kind: 'mermaid', text: 'flowchart TD\n A --> B[run(x)]' } as const;

  it('names the drawing, the line as it was written, and what is wrong, each on one line', () => {
    const note = correctNote([{ drawing, problem: 'unexpected\n"("', line: 2 }]);

    expect(note).toContain('could not draw a drawing of your reply.');
    expect(note).toContain(
      '- The mermaid block that begins with "flowchart TD", at line 2, "A --> B[run(x)]": unexpected "("\n',
    );
    expect(note).toContain('Write this block again');
  });

  it('leaves out a line that is not known, and counts several', () => {
    const empty = { kind: 'picture', text: '' } as const;
    const note = correctNote([
      { drawing, problem: 'took too long', line: 9 },
      { drawing: empty, problem: 'it is empty' },
    ]);

    expect(note).toContain('2 drawings of your reply');
    expect(note).toContain('"flowchart TD": took too long');
    expect(note).toContain('- The picture block that is empty: it is empty');
  });

  it('says with the next message that its text stands in its place', () => {
    const note = notDrawnNote([{ drawing, problem: 'unexpected "("', line: 2 }]);

    expect(note).toContain('the person sees their text in their place');
    expect(note).toContain('unexpected "("');
  });
});
