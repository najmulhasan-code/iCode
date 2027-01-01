import {
  type ChatsListResult,
  type ChatsOpenResult,
  CoreErrorCode,
  ErrorCode,
  type RequestMessage,
  type SavedChats,
  type StorageConfig,
  isChatsDeleteParams,
  isChatsListParams,
  isChatsOpenParams,
} from '@icode/protocol';
import { ChatFile, codeOf, openChatGroup, refusalOf } from './chatFile.js';
import { deleteChat as deleteChatFile, listChats as listChatFiles } from './chatFolder.js';
import { ChatLocks } from './chatLock.js';
import { type ChatPlace, ChatSaver } from './chatSaving.js';
import { pastEntries } from './savedChatsView.js';
import { messagesForRequest } from './sessionRecords.js';
import type { Connection } from '../connection.js';
import { Conversation } from '../context/conversation.js';
import type { OpenConversations } from '../conversations.js';
import { StorageRefused } from '../storage.js';

/**
 * The saved chats of one connection: the place they are kept in, what saves
 * each conversation there, and the answers to requests for them.
 */
export function savedChatsOf(
  { send, reply, fail }: Connection,
  { conversations, toolsOf, deleting, preparing, repliedBy, newConversationId }: OpenConversations,
  log: (text: string) => void,
) {
  /** Where the chats of this connection are saved, once that place was looked at. */
  let chats: ChatPlace | undefined;
  /** Why no chat is saved on this connection, when none is: no storage was given, or it failed. */
  let chatsOff: 'not-configured' | 'unavailable' = 'not-configured';
  /** What saves each conversation, and the turn it stops when the chat is taken over. */
  const savers = new WeakMap<Conversation, { saver: ChatSaver; turn?: AbortController }>();
  /**
   * The saver of a conversation, made with its first turn when chats are
   * saved, or when a saved chat is opened as the conversation.
   */
  const saverOf = (
    conversation: Conversation,
    opened?: { readonly from: ChatFile; readonly toldHeld: boolean },
  ) => {
    if (chats === undefined) {
      return undefined;
    }
    let held = savers.get(conversation);
    if (held === undefined) {
      const made: { saver: ChatSaver; turn?: AbortController } = {
        saver: new ChatSaver({
          ...chats,
          ...opened,
          // The chat is another window's now: what this one does for it stops.
          onTaken: () => {
            log('another window went on with a chat');
            made.turn?.abort();
          },
        }),
      };
      savers.set(conversation, made);
      held = made;
    }
    return held;
  };

  /**
   * Finds the place of the saved chats in the storage the client gave, when
   * it gave one. A storage that cannot be used turns saving off and fails
   * nothing: its reason is told, and never a path.
   */
  const openSavedChats = async (storage: StorageConfig | undefined): Promise<SavedChats> => {
    if (storage === undefined) {
      return { state: 'off', why: 'not-configured' };
    }
    try {
      const group = await openChatGroup(storage.root, storage.folders);
      chats = { group, locks: new ChatLocks() };
      return { state: 'on' };
    } catch (error) {
      const refused = error instanceof StorageRefused ? error : undefined;
      const reason = refused?.why ?? 'failed';
      const code = refused?.code;
      // Only the reason and the code: the message of a failure of the disk holds a path.
      log(`saved chats are off: ${reason}${code === undefined ? '' : ` (${code})`}`);
      chatsOff = 'unavailable';
      return { state: 'off', why: 'refused', reason, ...(code === undefined ? {} : { code }) };
    }
  };

  /** The conversation of this connection that saves into a chat, with its name. */
  const conversationOfChat = (chatId: string): [string, Conversation] | undefined =>
    [...conversations].find(([, conversation]) => savers.get(conversation)?.saver.chat === chatId);

  /** Fails a request about saved chats when none are kept. */
  const noChats = (request: RequestMessage): Promise<unknown> =>
    fail(request.id, CoreErrorCode.SavedChatsOff, 'no chats are saved on this connection');

  /** Fails a request about a saved chat that could not be had, saying why in one word. */
  const unavailable = (request: RequestMessage, outcome: string): Promise<unknown> => {
    const why = ['missing', 'damaged', 'newer', 'too-large', 'held', 'busy'].includes(outcome)
      ? outcome
      : // No line of it can be read.
        outcome === 'empty'
        ? 'damaged'
        : 'failed';
    return send({
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: CoreErrorCode.SavedChatUnavailable,
        message: `the saved chat could not be had (${why})`,
        data: { why },
      },
    });
  };

  /** Fails a request about a saved chat that is a conversation of this connection. */
  const inUse = (request: RequestMessage, conversationId: string): Promise<unknown> =>
    send({
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: CoreErrorCode.SavedChatInUse,
        message: 'the saved chat is a conversation of this connection',
        data: { conversationId },
      },
    });

  const listChats = async (request: RequestMessage): Promise<void> => {
    if (!isChatsListParams(request.params)) {
      await fail(request.id, ErrorCode.InvalidParams, 'chats/list takes only a cursor');
      return;
    }
    if (chats === undefined) {
      await noChats(request);
      return;
    }
    let result: ChatsListResult;
    try {
      result = await listChatFiles(chats.group, chats.locks, request.params?.after);
    } catch (error) {
      // Only the code: the message of a failure of the disk holds a path.
      log(`the saved chats could not be listed: ${codeOf(error) ?? 'no code'}`);
      await unavailable(request, refusalOf(error));
      return;
    }
    await reply(request.id, result);
  };

  const openChat = async (request: RequestMessage): Promise<void> => {
    if (!isChatsOpenParams(request.params)) {
      await fail(request.id, ErrorCode.InvalidParams, 'chats/open needs the id of a chat');
      return;
    }
    if (chats === undefined) {
      await noChats(request);
      return;
    }
    const { chatId } = request.params;
    const open = conversationOfChat(chatId);
    if (open !== undefined) {
      await inUse(request, open[0]);
      return;
    }
    // Looked at first: a window that lets go meanwhile has written its last.
    const use = await chats.locks.look(chats.group, chatId).catch(() => 'free' as const);
    const elsewhere = use === 'held';
    const read = await ChatFile.open(chats.group, chatId);
    if (read.outcome !== 'done') {
      await unavailable(request, read.outcome);
      return;
    }
    // Opened twice at once: the first that read it has it.
    const already = conversationOfChat(chatId);
    if (already !== undefined) {
      await inUse(request, already[0]);
      return;
    }
    const from = read.value;
    const { reading } = from;
    const conversation = Conversation.restore(
      messagesForRequest(reading),
      reading.pending,
      reading.memory,
      reading.shortening,
      typeof reading.context === 'object' ? reading.context.usedTokens : undefined,
    );
    // Who wrote the last reply the conversation holds, as the live engine
    // would know it, so that a change of model is told. A model without a
    // name gets a key that no chosen model has, so the note is always told.
    const lastReply = reading.messages.findLastIndex(({ role }) => role === 'assistant');
    const wrote = reading.turns.find(({ start }) => start.turn === reading.turnOf[lastReply]);
    if (wrote !== undefined) {
      const answered =
        wrote.end !== undefined && 'model' in wrote.end ? wrote.end.model : undefined;
      const named = answered ?? wrote.start.request.model;
      repliedBy.set(
        conversation,
        named === undefined
          ? { key: JSON.stringify(['saved', wrote.start.request.adapter]) }
          : { key: named, name: named },
      );
    }
    const saver = saverOf(conversation, { from, toldHeld: elsewhere })?.saver;
    const conversationId = newConversationId();
    conversations.set(conversationId, conversation);
    const why = saver?.stopped;
    const result: ChatsOpenResult = {
      conversationId,
      entries: pastEntries(from, elsewhere),
      ...(reading.context === undefined || reading.context === 'unavailable'
        ? {}
        : { context: reading.context }),
      saving: why === undefined ? { state: 'on' } : { state: 'stopped', why },
      ...(elsewhere ? { elsewhere } : {}),
    };
    await reply(request.id, result);
  };

  const deleteChat = async (request: RequestMessage): Promise<void> => {
    if (!isChatsDeleteParams(request.params)) {
      await fail(request.id, ErrorCode.InvalidParams, 'chats/delete needs the id of a chat');
      return;
    }
    if (chats === undefined) {
      await noChats(request);
      return;
    }
    const { chatId } = request.params;
    const open = conversationOfChat(chatId);
    if (open !== undefined && (open[1].busy || preparing.has(open[1]) || deleting.has(open[1]))) {
      await inUse(request, open[0]);
      return;
    }
    // No turn starts in its conversation while the chat is deleted.
    if (open !== undefined) {
      deleting.add(open[1]);
    }
    try {
      await (open === undefined ? undefined : savers.get(open[1])?.saver.settled());
      const deleted = await deleteChatFile(chats.group, chats.locks, chatId);
      if (deleted !== 'done') {
        await unavailable(request, deleted);
        return;
      }
      // The conversation ends with its chat, and what its commands still run.
      if (open !== undefined) {
        conversations.delete(open[0]);
        await toolsOf.get(open[1])?.end?.();
      }
      await reply(request.id, {});
    } finally {
      if (open !== undefined) {
        deleting.delete(open[1]);
      }
    }
  };

  return {
    openSavedChats,
    /** The place, once it was looked at and can be used. */
    get place() {
      return chats;
    },
    /** Why no chat is saved, when none is. */
    get off() {
      return chatsOff;
    },
    savers,
    saverOf,
    listChats,
    openChat,
    deleteChat,
  };
}
