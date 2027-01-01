import { describe, expect, it } from 'vitest';
import { codeBlocks } from './codeBlocks.js';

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

  it.each([
    ['has one', '```mermaid\nx\n```\nWords', true],
    ['has none', '```mermaid\nx\n\nWords', false],
    ['has only that of a later block', '```mermaid\nx\n\nWords\n```ts\ny\n```', false],
    ['shows a block inside a longer fence', '````md\n```ts\ny\n```\n````', true],
  ])('say whether their own closing fence is there: one that %s', (_, text, closed) => {
    expect(codeBlocks(text).map((block) => block.closed)).toEqual([closed]);
  });
});
