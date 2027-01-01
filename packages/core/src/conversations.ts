import { Conversation } from './context/conversation.js';
import type { Who } from './context/switchNote.js';
import { SentMessages } from './loop/sentMessages.js';
import type { ConversationTools } from './tools/toolSet.js';

/**
 * The conversations of one connection, and what is kept beside each of them
 * while it is open.
 */
export function openConversations(createConversationId: () => string) {
  /** The conversations of this client. They live as long as the connection. */
  const conversations = new Map<string, Conversation>();
  /** The tools of each conversation, made when it first needs them. */
  const toolsOf = new WeakMap<Conversation, ConversationTools>();
  /** The conversations whose saved chat is being deleted. No turn starts in them meanwhile. */
  const deleting = new WeakSet<Conversation>();
  /** The conversations whose turn reads the project rules before it begins. */
  const preparing = new WeakSet<Conversation>();
  /** Who wrote the last reply that each conversation kept. */
  const repliedBy = new WeakMap<Conversation, Who>();
  /** What the person sent into each conversation while it worked. */
  const sentIn = new WeakMap<Conversation, SentMessages>();
  const sentOf = (conversation: Conversation): SentMessages => {
    // Numbers go on from those the conversation holds, so that each names one message.
    const sent =
      sentIn.get(conversation) ??
      new SentMessages(
        conversation.messages
          .flatMap(({ parts }) => parts)
          .reduce((most, part) => Math.max(most, part.kind === 'text' ? (part.sent ?? 0) : 0), 0),
      );
    sentIn.set(conversation, sent);
    return sent;
  };

  /** A name for a new conversation of this connection. */
  const newConversationId = (): string => {
    let conversationId = createConversationId();
    while (conversations.has(conversationId)) {
      conversationId = createConversationId();
    }
    return conversationId;
  };

  return { conversations, toolsOf, deleting, preparing, repliedBy, sentOf, newConversationId };
}

export type OpenConversations = ReturnType<typeof openConversations>;
