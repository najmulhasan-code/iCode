import { describe, expect, it } from 'vitest';
import type { ChatIdentity } from './chatStore.js';
import { chatItem, pastEntries } from './savedChatsView.js';

describe('saved chats as a client shows them', () => {
  it('groups the replies and tools of each turn into one reply, in the order they came, each thinking after the tools before it', () => {
    expect(
      pastEntries([
        { kind: 'user', turn: 0, text: 'Fix a.ts' },
        {
          kind: 'reply',
          turn: 0,
          text: 'I will look.',
          thinking: [{ summary: 'Where to start', elapsedMs: 50 }],
        },
        { kind: 'tool', turn: 0, key: 'k1', name: 'read_file', target: 'a.ts', state: 'succeeded' },
        { kind: 'sent', turn: 0, text: 'and b.ts', state: 'dropped' },
        { kind: 'tool', turn: 0, key: 'k2', name: 'edit_file', target: 'a.ts', state: 'succeeded' },
        {
          kind: 'reply',
          turn: 0,
          text: 'Fixed.',
          stopReason: 'end',
          elapsedMs: 900,
          thinking: [{ summary: 'Planning', elapsedMs: 100 }],
        },
        { kind: 'user', turn: 1, text: 'Again', at: 1_700_000_000_000 },
        { kind: 'error', turn: 1, failure: 'rate-limited', elapsedMs: 50 },
        { kind: 'user', turn: 2, text: 'Once more', at: 0 },
        { kind: 'notice', turn: 2, notice: 'not-saved', why: 'full' },
      ]),
    ).toEqual([
      { kind: 'user', text: 'Fix a.ts' },
      {
        kind: 'reply',
        parts: [
          { kind: 'text', text: 'I will look.' },
          { kind: 'tool', call: 0, name: 'read_file', target: 'a.ts', state: 'succeeded' },
          { kind: 'sent', text: 'and b.ts', state: 'dropped' },
          { kind: 'tool', call: 1, name: 'edit_file', target: 'a.ts', state: 'succeeded' },
          { kind: 'text', text: 'Fixed.' },
        ],
        stopReason: 'end',
        elapsedMs: 900,
        thinking: [
          { summary: 'Where to start', elapsedMs: 50, afterCall: 0 },
          { summary: 'Planning', elapsedMs: 100, afterCall: 2 },
        ],
      },
      { kind: 'user', text: 'Again', at: 1_700_000_000_000 },
      { kind: 'error', failure: 'rate-limited', elapsedMs: 50 },
      { kind: 'user', text: 'Once more' },
      { kind: 'notice', notice: 'not-saved', why: 'full' },
    ]);
  });

  it('gives a list row a title on one line, cut short without breaking a character', () => {
    const identity: ChatIdentity = {
      chat: 'a'.repeat(32),
      epoch: 1,
      revision: 1,
      count: 1,
      head: '',
    };

    const row = chatItem({
      chat: identity.chat,
      identity,
      first: `Fix\n  this ${'x'.repeat(190)}\u{1F600}more`,
      turns: 2,
      createdAt: 1,
      lastAt: 5,
      open: false,
    });

    expect(row.title).toBe(`Fix this ${'x'.repeat(190)}`);
    expect(row).toMatchObject({ chatId: identity.chat, turns: 2, lastAt: 5 });
    expect(row).not.toHaveProperty('open');
    expect(
      chatItem({
        chat: identity.chat,
        identity,
        first: null,
        turns: 0,
        createdAt: 1,
        lastAt: 5,
        open: true,
      }),
    ).toMatchObject({ open: true });
  });
});
