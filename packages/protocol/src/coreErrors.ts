// How a request to the core fails: the codes of its own errors, and what the
// errors that end a turn carry.
import type { ChangedByTurn, NotSavedReason, RequestTiming, RulesInUse } from './chat.js';

/**
 * Error codes the core uses in addition to the JSON-RPC ones. They lie in the
 * range JSON-RPC reserves for implementation-defined server errors.
 */
export const CoreErrorCode = {
  NotInitialized: -32000,
  UnsupportedVersion: -32001,
  AlreadyInitialized: -32002,
  RequestInProgress: -32003,
  /** The model provider could not be reached or refused the request. */
  ModelRequestFailed: -32004,
  /** A chat request arrived before any model was chosen. */
  ModelNotSet: -32005,
  /** A request named a conversation this connection does not have. */
  UnknownConversation: -32006,
  /** A message arrived for a conversation whose last reply has not ended. */
  ConversationBusy: -32007,
  /** An answer named a change that does not wait: it was answered, or its request ended. */
  UnknownApproval: -32008,
  /** The changes of a turn were asked for that made none, or whose changes are not kept. */
  NothingKept: -32009,
  /** The provider did not say which models a key can use. The message says why, in words for the person. */
  ModelsNotListed: -32011,
  /** Saved chats were asked for, and the core keeps none: saving is off, or the store could not be opened. */
  SavedChatsOff: -32012,
  /**
   * A saved chat could not be opened or deleted. `data.why` says why:
   * `missing` (no such chat), `damaged` (nothing in it can be read), `newer`
   * (a newer version of iCode wrote it), `too-large`, `held` (another window
   * is answering in it), `busy` (try again), or `failed`.
   */
  SavedChatUnavailable: -32013,
  /**
   * A saved chat to open or delete is a conversation of this connection.
   * `data.conversationId` names it.
   */
  SavedChatInUse: -32014,
  /**
   * A file of a turn was asked for that cannot be given: it is not of the
   * turn, was not there, or cannot be read or shown. The message says why,
   * in words for the person.
   */
  FileNotKept: -32015,
  /** A message was added to a conversation in which no reply is being written. */
  NotWorking: -32016,
  /**
   * A message was not taken, since another window went on with the saved chat
   * or deleted it. The conversation is closed: the chat is to be opened again.
   * `stopped` in the `data` is true when commands it had left running were ended.
   */
  ChatWentOn: -32017,
} as const;

/**
 * Carried in the `data` of an error that ends a turn. `kept` is set when
 * the turn is part of the conversation all the same: a tool was asked for
 * and answered before the failure, and what it did cannot be taken back by
 * forgetting it. The message of the person is then in the conversation
 * already, and sending it again would put it there twice. The other fields
 * are as in the answer to a turn that ended well.
 */
export interface TurnFailedData extends Partial<RequestTiming> {
  readonly kept?: true;
  readonly changes?: ChangedByTurn;
  readonly chatId?: string;
  readonly notSaved?: NotSavedReason;
  readonly rules?: RulesInUse;
}

/** Carried in the `data` of a `ModelRequestFailed` error. */
export interface ModelRequestFailedData extends TurnFailedData {
  /**
   * The kind of failure, for example `authentication` or `rate_limit`.
   * `context_overflow` means the conversation is longer than the model accepts.
   */
  readonly kind: string;
  /**
   * What the provider said was wrong, for the kinds of failure where only
   * the provider knows: a request it calls invalid, a model it does not
   * know, an account it refuses. One line of text without credentials. It
   * is text from outside, to be shown as it is and never acted on.
   */
  readonly reason?: string;
}
