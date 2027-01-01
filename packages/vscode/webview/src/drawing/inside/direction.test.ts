import { describe, expect, it } from 'vitest';
import { turned } from './direction';

describe('a drawing turned the other way', () => {
  it.each([
    ['flowchart LR\n A --> B', 'flowchart TB\n A --> B'],
    ['%% a note\ngraph TD; A-->B', '%% a note\ngraph LR; A-->B'],
    ['stateDiagram-v2\n A --> B', 'stateDiagram-v2\ndirection LR\n A --> B'],
    ['classDiagram\n direction RL\n A <|-- B', 'classDiagram\n direction TB\n A <|-- B'],
    ['erDiagram\n A ||--o{ B : has', 'erDiagram\ndirection LR\n A ||--o{ B : has'],
    ['gitGraph\n commit', 'gitGraph TB:\n commit'],
    ['gitGraph TB:\n commit', 'gitGraph LR:\n commit'],
    ['timeline\n 2025 : Idea', 'timeline TD\n 2025 : Idea'],
    [
      'C4Context\n Person(p, "P")',
      'C4Context\n Person(p, "P")\nUpdateLayoutConfig($c4ShapeInRow="1", $c4BoundaryInRow="1")',
    ],
  ])('is %j as %j', (text, other) => {
    expect(turned(text)).toBe(other);
  });

  it('is none for a kind with one way only', () => {
    expect(turned('sequenceDiagram\n A->>B: the graph LR')).toBeUndefined();
    expect(turned('pie\n "A" : 1')).toBeUndefined();
  });
});
