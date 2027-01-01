import { describe, expect, it } from 'vitest';
import type { ChatMessage, MessagePart, ModelEvent } from './model.js';
import { createOpenAIResponsesModel } from './openaiResponses.js';
import type { ToolDefinition } from '../tools/tools.js';

// This test calls the real Responses API of OpenAI and costs a small amount
// of money. It is skipped unless all three variables are set.
//
//   ICODE_LIVE_TESTS=1 OPENAI_API_KEY=<key> OPENAI_MODEL=<model> npx vitest run packages/core/src/openaiResponses.live.test.ts
const apiKey = process.env.OPENAI_API_KEY ?? '';
const modelName = process.env.OPENAI_MODEL ?? '';
const enabled = process.env.ICODE_LIVE_TESTS === '1' && apiKey !== '' && modelName !== '';

const READ: ToolDefinition = {
  name: 'read_file',
  description: 'Returns the text of a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

describe.skipIf(!enabled)('the Responses API of OpenAI', () => {
  it('asks for a tool, takes its result, and answers from it', { timeout: 180_000 }, async () => {
    const model = createOpenAIResponsesModel({ apiKey, model: modelName });
    const ask = async (messages: readonly ChatMessage[]): Promise<ModelEvent[]> => {
      const events: ModelEvent[] = [];
      for await (const event of model.stream({
        system: 'You are a coding agent. Use the tool to read files.',
        messages,
        tools: [READ],
        signal: new AbortController().signal,
      })) {
        events.push(event);
      }
      return events;
    };
    const question: ChatMessage = {
      role: 'user',
      parts: [
        {
          kind: 'text',
          text: 'Three files exist: p.txt, q.txt and r.txt. The right one has the third letter after the letter that comes two before the 17th letter of the alphabet. Work it out, read that file, and reply with the word it holds.',
        },
      ],
    };

    const first = await ask([question]);
    const firstEnd = first.at(-1);
    expect(firstEnd).toMatchObject({ type: 'end', reason: 'tool_use' });
    const parts: readonly MessagePart[] = firstEnd?.type === 'end' ? (firstEnd.parts ?? []) : [];
    const asked = parts.flatMap((part) => (part.kind === 'tool-request' ? [part.request] : []));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ name: 'read_file', state: 'valid', input: { path: 'r.txt' } });

    // When the model thought, its thinking is kept before the request, to go back.
    expect(parts.at(-1)?.kind).toBe('tool-request');

    const answered: ChatMessage[] = [
      question,
      { role: 'assistant', parts },
      {
        role: 'user',
        parts: [
          {
            kind: 'tool-result',
            result: { requestKey: asked[0]?.key ?? '', content: 'marmalade', failed: false },
          },
        ],
      },
    ];
    const second = await ask(answered);
    const textOf = (events: readonly ModelEvent[]): string =>
      events
        .filter((event) => event.type === 'text')
        .map((event) => event.text)
        .join('');
    const secondEnd = second.at(-1);
    expect(textOf(second).toLowerCase()).toContain('marmalade');
    expect(secondEnd).toMatchObject({ type: 'end', reason: 'end' });

    // The finished reply goes back as it was kept, with a harder question after it.
    const kept: readonly MessagePart[] =
      secondEnd?.type === 'end' && secondEnd.parts !== undefined
        ? secondEnd.parts
        : [{ kind: 'text', text: textOf(second) }];
    const third = await ask([
      ...answered,
      { role: 'assistant', parts: kept },
      {
        role: 'user',
        parts: [
          {
            kind: 'text',
            text: 'Take that word, count its letters, and reply with only the number times 7. Do not use a tool.',
          },
        ],
      },
    ]);
    const thirdEnd = third.at(-1);
    const thirdParts = thirdEnd?.type === 'end' ? (thirdEnd.parts ?? []) : [];
    const fourth = await ask([
      ...answered,
      { role: 'assistant', parts: kept },
      { role: 'user', parts: [{ kind: 'text', text: 'Count its letters times 7.' }] },
      {
        role: 'assistant',
        parts: thirdParts.length > 0 ? thirdParts : [{ kind: 'text', text: textOf(third) }],
      },
      { role: 'user', parts: [{ kind: 'text', text: 'Reply with the single word: ready' }] },
    ]);
    process.stderr.write(
      `live kept parts: ${kept.map((part) => part.kind).join(', ')}
live third: ${JSON.stringify(textOf(third))} parts: ${thirdParts.map((part) => part.kind).join(', ')}
live fourth: ${JSON.stringify(textOf(fourth))}
`,
    );

    expect(textOf(third)).toContain('63');
    expect(textOf(fourth).toLowerCase()).toContain('ready');
  });
});
