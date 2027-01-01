import { describe, expect, it } from 'vitest';
import type { ChatFile } from './chatFile.js';
import type { DisplayEntry, SessionReading } from './rebuiltChat.js';
import { pastEntries } from './savedChatsView.js';
import type { TurnStart } from './sessionRecords.js';

/** A chat that shows these entries, and ends in the way that is given. */
const chat = (
  display: readonly DisplayEntry[],
  more: Partial<Pick<ChatFile, 'damage' | 'newer' | 'tail'>> & { readonly open?: TurnStart } = {},
): Pick<ChatFile, 'reading' | 'damage' | 'newer' | 'tail'> => ({
  reading: { display, open: more.open } as unknown as SessionReading,
  damage: more.damage,
  newer: more.newer ?? false,
  tail: more.tail,
});

describe('saved chats as a client shows them', () => {
  it('groups the replies and tools of each turn into one reply, in the order they came, each thinking after the tools before it', () => {
    expect(
      pastEntries(
        chat([
          { kind: 'user', turn: 0, text: 'Fix a.ts' },
          {
            kind: 'reply',
            turn: 0,
            text: 'I will look.',
            thinking: [{ summary: 'Where to start', elapsedMs: 50 }],
          },
          {
            kind: 'tool',
            turn: 0,
            key: 'k1',
            name: 'read_file',
            target: 'a.ts',
            state: 'succeeded',
          },
          { kind: 'sent', turn: 0, text: 'and b.ts', state: 'dropped' },
          {
            kind: 'tool',
            turn: 0,
            key: 'k2',
            name: 'edit_file',
            target: 'a.ts',
            state: 'succeeded',
          },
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
        false,
      ),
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

  const OPEN: TurnStart = { turn: 0, user: 'Go', request: { adapter: 'a', builder: 1 } };
  const unended: DisplayEntry[] = [
    { kind: 'user', turn: 0, text: 'Go' },
    { kind: 'notice', turn: 0, notice: 'open' },
  ];
  const notices = (...given: Parameters<typeof pastEntries>): string[] =>
    pastEntries(...given).flatMap((entry) => (entry.kind === 'notice' ? [entry.notice] : []));

  it('says of a turn without an end that it broke off, unless another window writes it now', () => {
    expect(notices(chat(unended, { open: OPEN }), false)).toEqual(['interrupted']);
    expect(notices(chat(unended, { open: OPEN }), true)).toEqual(['open']);
  });

  it('says when what was written last cannot be read, and nothing of a reply that broke off in a line', () => {
    const ended: DisplayEntry[] = [
      { kind: 'user', turn: 0, text: 'Go' },
      { kind: 'reply', turn: 0, text: 'Gone.', stopReason: 'end' },
    ];
    expect(notices(chat(ended, { tail: 'damaged' }), false)).toEqual(['last-damaged']);
    // What the person wrote next never arrived whole.
    expect(notices(chat(ended, { tail: 'unfinished' }), false)).toEqual(['last-damaged']);
    // Another window is writing it now, or the turn shows already that it broke off.
    expect(notices(chat(ended, { tail: 'unfinished' }), true)).toEqual([]);
    expect(notices(chat(unended, { open: OPEN, tail: 'unfinished' }), false)).toEqual([
      'interrupted',
    ]);
  });

  it('says once that the rest of a chat cannot be read, and when a newer iCode wrote it', () => {
    expect(notices(chat(unended, { open: OPEN, newer: true }), false)).toEqual(['newer']);
    expect(notices(chat(unended, { open: OPEN, damage: 'a line is missing' }), false)).toEqual([
      'damaged',
    ]);
  });
});
