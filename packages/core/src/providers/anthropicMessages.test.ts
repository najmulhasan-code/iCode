import { describe, expect, it } from 'vitest';
import { echoAfterFallback } from './anthropicMessages.js';

describe('echoAfterFallback', () => {
  it('leaves everything as it is when no other model took over', () => {
    const blocks = [
      { type: 'thinking' as const, thinking: '', signature: 's' },
      { type: 'text' as const, text: 'x' },
    ];
    expect(echoAfterFallback(blocks)).toEqual(blocks);
  });

  it('keeps text, paired server tool calls and the marker before the last fallback, and all after it', () => {
    const marker = { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } };
    const blocks = [
      { type: 'thinking', thinking: '', signature: 's1' },
      { type: 'redacted_thinking', data: 'r' },
      { type: 'text', text: 'before' },
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
      { type: 'server_tool_use', id: 'srv_2', name: 'web_search', input: {} },
      { type: 'tool_use', id: 'tu_1', name: 'x', input: {} },
      { type: 'connector_text', text: 'hidden' },
      { type: 'web_search_tool_result', tool_use_id: 'srv_gone', content: [] },
      { type: 'unknown_tool_result', tool_use_id: 'srv_1', content: [] },
      marker,
      { type: 'thinking', thinking: '', signature: 's2' },
      { type: 'text', text: 'after' },
    ] as unknown as Parameters<typeof echoAfterFallback>[0];

    expect(echoAfterFallback(blocks).map((block) => block.type)).toEqual([
      'text',
      'server_tool_use',
      'web_search_tool_result',
      'fallback',
      'thinking',
      'text',
    ]);
  });
});
