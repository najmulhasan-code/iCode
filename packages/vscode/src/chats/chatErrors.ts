// What goes wrong in a chat, in words for the person.
import {
  type ChangedByTurn,
  CoreErrorCode,
  type NotSavedReason,
  type RequestTiming,
  RpcError,
  type RulesInUse,
  isChatId,
  isRulesInUse,
  readChangedByTurn,
  readRequestTiming,
} from '@icode/protocol';
import type { TurnRef } from './chatSession';

/** A failure with a message written for the person using the editor. */
export class ChatError extends Error {
  /** What the core measured about the request, when the failure came from it. */
  readonly timing: Partial<RequestTiming>;
  /** What the core said the turn changed in the files, when it said so. */
  changes: ChangedByTurn | undefined;
  /** The turn in the core, when it changed files: what they were can be asked for by it. */
  turn: TurnRef | undefined;
  /** The saved chat the conversation is kept in, when the core said so. */
  chatId: string | undefined;
  /** Why the conversation is not saved, when the core said so. */
  notSaved: NotSavedReason | undefined;
  /** The project rules the model was given, when the core said so. */
  rules: RulesInUse | undefined;
  /** The code of the core's error answer, when the failure was one. */
  code: number | undefined;

  constructor(message: string, timing: Partial<RequestTiming> = {}) {
    super(message);
    this.name = 'ChatError';
    this.timing = timing;
  }
}

/**
 * A saved chat to open is already a conversation of this window: the core
 * names it.
 */
export class SavedChatInUseError extends ChatError {
  readonly conversationId: string;

  constructor(conversationId: string) {
    super('This chat is already open.');
    this.name = 'SavedChatInUseError';
    this.conversationId = conversationId;
  }
}

/**
 * The core that held the conversation has stopped since, so the model no
 * longer has its history. Sending in it would silently begin again without it.
 */
export class ConversationLostError extends ChatError {
  constructor() {
    super(
      "This chat can no longer be continued, because iCode's engine restarted and the model lost its history. Start a new chat to continue. Your message goes with it.",
    );
    this.name = 'ConversationLostError';
  }
}

/**
 * Another window went on with the saved chat, or deleted it. The message was
 * not sent, and the conversation is closed: the chat is to be opened again.
 */
export class ChatWentOnError extends ConversationLostError {
  /** @param stopped Commands that the conversation had left running were ended with it. */
  constructor(readonly stopped = false) {
    super();
    this.message =
      'Another window went on with this chat, so your message was not sent. It is back in the message box.';
    this.name = 'ChatWentOnError';
  }
}

/** The words for a failure of the model, by the kind the core names it with. */
export function failureWords(kind: string): string {
  return MESSAGE_BY_FAILURE_KIND.get(kind) ?? 'The model request failed.';
}

const NOT_SAVED: readonly NotSavedReason[] = [
  'not-configured',
  'unavailable',
  'taken',
  'damaged',
  'newer',
  'setting',
  'too-large',
  'full',
  'failed',
];

/** Why a conversation is not saved, as the core told it, when it is one of the reasons known. */
export function readNotSaved(value: unknown): NotSavedReason | undefined {
  return NOT_SAVED.find((reason) => reason === value);
}

/** The id of a saved chat the core told, when it has the form of one. */
export function readChatId(value: unknown): string | undefined {
  return isChatId(value) ? value : undefined;
}

const MESSAGE_BY_FAILURE_KIND: ReadonlyMap<string, string> = new Map([
  [
    'authentication',
    'The provider rejected the API key. Choose another saved key, or add the key again, with the key button at the top of the panel.',
  ],
  ['permission', 'The provider refused the request. Check the account and its billing.'],
  [
    'not_found',
    'The provider does not know this model. Choose another by its name below the message.',
  ],
  ['invalid_request', 'The provider rejected the request as invalid.'],
  [
    'context_overflow',
    'This is more than the model accepts in one conversation. Shorten the message, or start a new chat.',
  ],
  [
    'missing_reasoning',
    'This service needs the thinking behind every earlier reply of a chat, and iCode cannot give it all for this one. Start a new chat, or choose a model of another service.',
  ],
  ['rate_limit', 'The provider is limiting requests right now. Try again in a moment.'],
  [
    'overloaded',
    'The provider reported an error on its side. Try again, or choose another model if it keeps happening.',
  ],
  ['connection', 'The provider could not be reached. Check the connection and the address.'],
]);

/** Why a saved chat could not be had, in words for the person. */
export function unavailableWords(data: unknown): string {
  const why = (data as { why?: unknown } | undefined)?.why;
  switch (why) {
    case 'missing':
      return 'This chat is no longer saved.';
    case 'damaged':
      return 'This saved chat is damaged and cannot be opened.';
    case 'newer':
      return 'This chat was saved by a newer version of iCode. Update iCode to open it.';
    case 'too-large':
      return 'This saved chat is too large to open.';
    case 'busy':
      return 'Another program is using this chat. Try again in a moment.';
    default:
      return 'The saved chat could not be opened.';
  }
}

/** A failure with what the core said, in its data, of the files the turn changed. */
function withChanges(failure: ChatError, data: unknown): ChatError {
  const told = data as
    { changes?: unknown; chatId?: unknown; notSaved?: unknown; rules?: unknown } | undefined;
  failure.changes = readChangedByTurn(told?.changes);
  failure.chatId = readChatId(told?.chatId);
  failure.notSaved = readNotSaved(told?.notSaved);
  failure.rules = isRulesInUse(told?.rules) ? told.rules : undefined;
  return failure;
}

export function toChatError(error: unknown): ChatError {
  if (error instanceof ChatError) {
    return error;
  }
  if (error instanceof RpcError) {
    if (error.code === CoreErrorCode.ModelRequestFailed) {
      const data = error.data as { kind?: unknown; reason?: unknown } | undefined;
      const kind = typeof data?.kind === 'string' ? data.kind : '';
      const words = failureWords(kind);
      // What the provider said, where the core passes it on: one line of plain text.
      const reason =
        typeof data?.reason === 'string' && data.reason !== '' && data.reason.length <= 400
          ? ` The provider said: ${data.reason}`
          : '';
      return withChanges(
        new ChatError(`${words}${reason}`, readRequestTiming(error.data)),
        error.data,
      );
    }
    if (error.code === CoreErrorCode.ChatWentOn) {
      return new ChatWentOnError(
        (error.data as { stopped?: unknown } | undefined)?.stopped === true,
      );
    }
    // Other error answers carry messages written in the core, which are safe to
    // show, and what the core measured when the request had reached a model.
    const failed = withChanges(
      new ChatError(error.message, readRequestTiming(error.data)),
      error.data,
    );
    failed.code = error.code;
    return failed;
  }
  return new ChatError(error instanceof Error ? error.message : 'The request failed.');
}
