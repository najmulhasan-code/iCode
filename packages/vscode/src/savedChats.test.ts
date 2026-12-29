import { describe, expect, it } from 'vitest';
import { chatEntriesOf } from './savedChats';

describe('a saved chat as the panel draws it', () => {
  it('keeps the order of text, tools and messages, and words each notice', () => {
    expect(
      chatEntriesOf([
        { kind: 'user', text: 'Fix a.ts' },
        {
          kind: 'reply',
          parts: [
            { kind: 'text', text: 'I will look.' },
            { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' },
            { kind: 'sent', text: 'And b.ts' },
            { kind: 'text', text: 'Fixed.' },
          ],
          stopReason: 'end',
          elapsedMs: 900,
        },
        { kind: 'user', text: 'Again', at: 1_700_000_000_000 },
        { kind: 'notice', notice: 'interrupted' },
        { kind: 'notice', notice: 'not-saved', why: 'full' },
      ]),
    ).toEqual([
      { kind: 'user', text: 'Fix a.ts' },
      {
        kind: 'reply',
        text: 'I will look.\n\nFixed.',
        stopReason: 'end',
        elapsedMs: 900,
        parts: [
          { kind: 'text', text: 'I will look.' },
          { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' },
          { kind: 'sent', key: 2, text: 'And b.ts' },
          { kind: 'text', text: 'Fixed.' },
        ],
      },
      { kind: 'user', text: 'Again', at: 1_700_000_000_000 },
      { kind: 'notice', text: 'This reply broke off before it ended, as when the editor closes.' },
      {
        kind: 'notice',
        text: 'Nothing after this was saved, because the saved chats reached their largest size.',
      },
    ]);
  });
});
