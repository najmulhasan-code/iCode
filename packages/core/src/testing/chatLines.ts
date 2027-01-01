import { type JournalKind, type JournalRecord, decodeLine, encodeLine } from '../chats/journal.js';
import type { RequestDescription, TurnEnd } from '../chats/sessionRecords.js';
import type { MessagePart } from '../providers/model.js';

// Lines of a chat file for tests, and the turns they are made of.

export type Body = Readonly<Record<string, unknown>>;
export type Line = [JournalKind, Body];

export const HEADER: Line = ['header', { format: 1, file: 'file-1' }];
export const REQUEST: RequestDescription = {
  adapter: 'anthropic',
  builder: 1,
  endpoint: 'https://api.example',
  model: 'model-a',
};

/**
 * The lines as a journal holds them: written to bytes, each chained to the
 * one before, and read back. So every test reads what a file would give.
 */
export function written(lines: readonly Line[]): readonly JournalRecord[] {
  let sum = '';
  return lines.map(([t, body], seq) => {
    const line = encodeLine({ seq, t, body }, sum);
    const read = decodeLine(line.bytes.subarray(0, -1), sum);
    if (typeof read === 'string' || read.record === undefined) {
      throw new Error(`a line is not read back: ${typeof read === 'string' ? read : t}`);
    }
    sum = line.sum;
    return read.record;
  });
}

export const text = (value: string): MessagePart => ({ kind: 'text', text: value });

export const BLOCK = { adapter: 'anthropic', endpoint: 'https://api.example', model: 'model-a' };
export const FULL_REPLY: Extract<TurnEnd, { readonly outcome: 'reply' }> = {
  turn: 0,
  outcome: 'reply',
  stopReason: 'end',
  text: 'Hello.',
  parts: [
    { kind: 'provider', source: { ...BLOCK, block: { type: 'thinking', signature: 'sig' } } },
    { kind: 'text', text: 'Hello.', source: { ...BLOCK, block: { type: 'text', text: 'Hello.' } } },
  ],
  usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0 },
  context: { usedTokens: 14, limitTokens: 1000 },
  model: 'model-a',
  elapsedMs: 1200,
  thinking: [{ summary: 'Thought about it.', elapsedMs: 800 }],
  at: 1_700_000_000_000,
};
