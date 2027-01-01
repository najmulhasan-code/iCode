import { expect, it } from 'vitest';
import { problemsOf } from './check';

// The real library: what it says of a mistake is what a model gets to read.

const said = async (text: string) => (await problemsOf([{ kind: 'mermaid', text }]))[0];

it('gives what is wrong with a text, and the line as the model wrote it', async () => {
  expect(await said('flowchart TD\n A[Start] --> B[run(x)]')).toEqual({
    drawing: 0,
    problem: 'unexpected "("',
    line: 2,
  });
  // The library leaves these lines out before it counts.
  const before = '---\ntitle: T\n---\n%%{init: {"theme": "dark"}}%%\n%% note\n';
  expect(await said(`${before}flowchart LR\n %% note\n A -> B`)).toMatchObject({ line: 8 });
  expect(await said('sequenceDiagram\n A->>B: Hi\n alt yes\n B->>A: Hi')).toMatchObject({
    problem: expect.stringContaining('something is not closed') as string,
    line: 4,
  });
  expect(await said('chart of sales\n 1 2 3')).toMatchObject({
    problem: 'No diagram type detected matching given configuration',
  });
}, 40_000);

it('refuses a picture whose copies hold more than can be drawn', async () => {
  const many = '<path d="M0 4H9"/>'.repeat(400);
  const text = `<svg viewBox="0 0 9 9"><g id="a">${many}</g>${'<use href="#a"/>'.repeat(20)}</svg>`;

  expect(await problemsOf([{ kind: 'picture', text }])).toEqual([
    { drawing: 0, problem: 'its copies hold more than 5000 shapes' },
  ]);
}, 40_000);

it('finds nothing wrong with what is drawn', async () => {
  expect(
    await problemsOf([
      { kind: 'mermaid', text: 'flowchart TD\n A["run(x)"] --> B' },
      { kind: 'picture', text: '<svg viewBox="0 0 9 9"><path d="M0 4H9" stroke="red"/></svg>' },
      { kind: 'picture', text: '<div style="height:8px;background:#08c"></div>' },
    ]),
  ).toEqual([]);
}, 40_000);
