import { describe, expect, it } from 'vitest';
import { withRedrawn } from './redrawn';

const was = { kind: 'mermaid', text: 'flowchart TB\n A[x(' } as const;
const now = { kind: 'mermaid', text: 'flowchart TB\n A["x("]' } as const;
const textAfter = (text: string, corrected: Parameters<typeof withRedrawn>[2] = now) =>
  withRedrawn([{ kind: 'text', text }], was, corrected)[0];

describe('a corrected drawing', () => {
  it('stands where the failed one was, in the reply it is of', () => {
    const tool = { kind: 'tool', call: 1, name: 'read' } as const;
    const parts = [
      { kind: 'text', text: `One\n\n\`\`\`mermaid\n${was.text}\n\`\`\`\n\nTwo` },
      tool,
      { kind: 'text', text: '```mermaid\nother\n```' },
    ] as const;

    expect(withRedrawn(parts, was, now)).toEqual([
      { kind: 'text', text: `One\n\n\`\`\`mermaid\n${now.text}\n\`\`\`\n\nTwo` },
      tool,
      parts[2],
    ]);
  });

  it('stays in the list the failed one was in', () => {
    expect(textAfter('1. a\n   ```mermaid\n   flowchart TB\n    A[x(\n   ```\n2. b')).toEqual({
      kind: 'text',
      text: '1. a\n   ```mermaid\n   flowchart TB\n    A["x("]\n   ```\n2. b',
    });
  });

  it('takes the place of one of two that are the same', () => {
    const block = `\`\`\`mermaid\n${was.text}\n\`\`\``;

    expect(textAfter(`${block}\n\n${block}`)).toEqual({
      kind: 'text',
      text: `\`\`\`mermaid\n${now.text}\n\`\`\`\n\n${block}`,
    });
  });

  it('cannot end its block by what is inside it', () => {
    const text = `\`\`\`mermaid\n${was.text}\n\`\`\``;
    const inside = '%% ```\nflowchart TB\n A';

    expect(textAfter(text, { kind: 'mermaid', text: inside })).toEqual({
      kind: 'text',
      text: `\`\`\`\`mermaid\n${inside}\n\`\`\`\``,
    });
  });
});
