import { describe, expect, it } from 'vitest';
import type { ChatMessage, MessagePart, ModelEvent } from './model.js';
import { createOpenAIResponsesModel } from './openaiResponses.js';
import type { ToolDefinition } from './tools.js';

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

    const second = await ask([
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
    ]);
    const text = second
      .filter((event) => event.type === 'text')
      .map((event) => event.text)
      .join('');
    const kinds = parts.map((part) => part.kind).join(', ');
    const thought = first.filter((event) => event.type === 'thinking').length;
    process.stderr.write(
      `live parts: ${kinds}\nlive thinking events: ${String(thought)}\nlive reply: ${JSON.stringify(text)}\nlive end: ${JSON.stringify(second.at(-1))}\n`,
    );

    expect(text.toLowerCase()).toContain('marmalade');
    expect(second.at(-1)).toMatchObject({ type: 'end', reason: 'end' });
  });
});
