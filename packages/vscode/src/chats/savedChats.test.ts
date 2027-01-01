import { describe, expect, it } from 'vitest';
import { chatEntriesOf } from './savedChats';

describe('a saved chat as the panel draws it', () => {
  it('shows a message kept for later once, and says what became of one that never began', () => {
    const [reply] = chatEntriesOf([
      {
        kind: 'reply',
        parts: [
          { kind: 'tool', call: 0, name: 'do_next', state: 'succeeded' },
          { kind: 'sent', text: 'read' },
          { kind: 'sent', text: 'began', state: 'started' },
          { kind: 'sent', text: 'waits', state: 'next' },
          { kind: 'sent', text: 'dropped', state: 'dropped' },
          { kind: 'sent', text: 'taken', state: 'taken' },
        ],
      },
    ]);
    const parts = reply?.kind === 'reply' ? (reply.parts ?? []) : [];
    // One that is `next` in a reply is shown where it began, and not here.
    expect(
      parts.flatMap((part) => (part.kind === 'sent' ? [[part.text, part.state]] : [])),
    ).toEqual([
      ['read', undefined],
      ['began', 'next'],
      ['waits', 'left'],
      ['dropped', 'dropped'],
      ['taken', 'taken'],
    ]);
  });

  it('names the images of a message where the message stands', () => {
    const images = [
      { id: 'a'.repeat(64), type: 'image/png' as const, width: 2, height: 1, size: 70 },
    ];
    const [asked, reply] = chatEntriesOf([
      { kind: 'user', text: '', images },
      { kind: 'reply', parts: [{ kind: 'sent', text: 'and this', images }] },
    ]);
    expect(asked).toEqual({ kind: 'user', text: '', images });
    expect(reply).toMatchObject({ parts: [{ kind: 'sent', text: 'and this', images }] });
  });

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
        text: 'Nothing after this was saved, because the disk is full.',
      },
    ]);
  });
});
