import { describe, expect, it } from 'vitest';
import {
  isChatsDeleteParams,
  isChatsListParams,
  isChatsListResult,
  isChatsOpenParams,
  isChatsOpenResult,
} from './savedChats.js';

describe('saved chats requests', () => {
  const chatId = '0123456789abcdef0123456789abcdef';

  it('takes only well formed requests and answers', () => {
    expect(isChatsListParams(undefined)).toBe(true);
    expect(isChatsListParams({ after: { lastAt: 5, chatId } })).toBe(true);
    expect(isChatsListParams({ after: { lastAt: -1, chatId } })).toBe(false);
    expect(isChatsOpenParams({ chatId })).toBe(true);
    expect(isChatsOpenParams({ chatId: '../chats' })).toBe(false);
    expect(isChatsDeleteParams({ chatId: chatId.toUpperCase() })).toBe(false);
    expect(isChatsListResult({ chats: [{ chatId, title: 'Fix it', turns: 1, lastAt: 5 }] })).toBe(
      true,
    );
    expect(
      isChatsListResult({ chats: [{ chatId, title: 'Fix it', turns: 1, lastAt: 5, open: true }] }),
    ).toBe(true);
    expect(
      isChatsListResult({ chats: [{ chatId, title: 'Fix it', turns: 1, lastAt: 5, open: false }] }),
    ).toBe(false);
    expect(
      isChatsListResult({ chats: [{ chatId, title: 'x'.repeat(201), turns: 1, lastAt: 5 }] }),
    ).toBe(false);
    expect(
      isChatsOpenResult({
        conversationId: 'c1',
        entries: [
          { kind: 'user', text: 'Fix it' },
          {
            kind: 'reply',
            parts: [{ kind: 'tool', call: 0, name: 'read_file', state: 'succeeded' }],
          },
          { kind: 'notice', notice: 'not-saved', why: 'full' },
        ],
        saving: { state: 'stopped', why: 'full' },
      }),
    ).toBe(true);
    expect(
      isChatsOpenResult({
        conversationId: 'c1',
        entries: [{ kind: 'reply', parts: [{ kind: 'tool', call: 0, name: 'x', state: 'done' }] }],
        saving: { state: 'on' },
      }),
    ).toBe(false);
  });
});
