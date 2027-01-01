import { expect, it } from 'vitest';
import { pictureName } from './pictureName';

it.each([
  ['mermaid', 'gantt\n title The first release\n section Build', 'The first release'],
  ['mermaid', 'pie title Where the time goes\n "Reading" : 45', 'Where the time goes'],
  ['mermaid', '---\ntitle: Orders\n---\nflowchart LR\n A --> B', 'Orders'],
  [
    'mermaid',
    '---\nconfig:\n  look: handDrawn\n---\n%% a note\nflowchart LR\n A --> B',
    'flowchart',
  ],
  ['mermaid', 'stateDiagram-v2\n [*] --> Idle', 'state diagram'],
  ['mermaid', 'newKind\n a', 'diagram'],
  ['picture', '<svg><title>The water &amp; the sun</title></svg>', 'The water the sun'],
  ['picture', '<div><h2 class="a">What <b>to</b>\n do</h2></div>', 'What to do'],
  ['picture', '<svg><rect/></svg>', 'picture'],
  ['scene', '// A small house\nscene.add(house);', 'A small house'],
  ['scene', 'scene.add(house);', '3D scene'],
  // A search that begins anew at every line is very slow on this many lines.
  ['mermaid', `flowchart LR\n A --> B${'\n'.repeat(200_000)}`, 'flowchart'],
])('names a %s picture %j', (kind, text, name) => {
  expect(pictureName(kind, text)).toBe(name);
});
