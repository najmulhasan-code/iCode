import {
  type AddedState,
  APPROVAL_ANSWERS,
  MAX_APPROVE_SAID,
  type ApprovalAnswer,
  CANCEL_METHOD,
  CHAT_ADDED_METHOD,
  CHAT_ADD_METHOD,
  CHAT_APPROVAL_METHOD,
  CHAT_APPROVE_METHOD,
  CHAT_DELTA_METHOD,
  CHAT_DRAWINGS_METHOD,
  CHAT_DRAWN_METHOD,
  CHAT_REDRAWN_METHOD,
  type ChatDrawnParams,
  type Drawing,
  type DrawingProblem,
  isChatDrawingsParams,
  isChatRedrawnParams,
  CHAT_SEND_METHOD,
  CHAT_THINKING_METHOD,
  CHAT_SAVED_METHOD,
  CHAT_TAKE_METHOD,
  CHAT_TOOL_METHOD,
  CHAT_TURN_FILE_METHOD,
  CHAT_TURN_LINES_METHOD,
  CHAT_TURN_REVIEW_METHOD,
  type ChatTurnFileParams,
  type ChatTurnLinesResult,
  type ChatTurnParams,
  type ChatTurnReviewResult,
  isChatTurnFileResult,
  isChatTurnLinesResult,
  isChatTurnReviewResult,
  isChatSavedParams,
  CHAT_CLOSE_METHOD,
  CONVERSATION_CREATE_METHOD,
  type CancelParams,
  type ChatAddParams,
  type ChatTakeParams,
  type ChangedByTurn,
  type ChatApproveParams,
  type ChatDeltaParams,
  type ChatSendParams,
  type ChatSendResult,
  type ChatCloseParams,
  type ContextSize,
  CHATS_DELETE_METHOD,
  CHATS_LIST_METHOD,
  CHATS_OPEN_METHOD,
  type ChatsCursor,
  type ChatsDeleteParams,
  type NotSavedReason,
  type RulesInUse,
  isRulesInUse,
  type ChatsListParams,
  type ChatsListResult,
  type ChatsOpenParams,
  type ChatsOpenResult,
  CoreErrorCode,
  isChatsListResult,
  isChatsOpenResult,
  type RequestTiming,
  type NotificationMessage,
  type RequestId,
  RpcError,
  isChatAddResult,
  isChatAddedParams,
  isChatApprovalParams,
  isChatCommandApprovalParams,
  SET_MODEL_METHOD,
  EFFORT_LEVELS_METHOD,
  type EffortLevel,
  isEffortLevelsResult,
  type SetModelParams,
  type StopReason,
  isChatThinkingParams,
  isChatTakeResult,
  isChatToolParams,
  isConversationCreateResult,
  readChangedByTurn,
  readRequestTiming,
} from '@icode/protocol';
import type { ChangeDecision, ChangeQuestion } from './changeDecisions';
import type { CommandDecision, CommandQuestion } from './commandDecisions';
import type { CoreSession } from './coreProcess';
import type { ToolStep } from './panelProtocol';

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

/** One turn of a conversation in the core: what is needed to ask the core what it changed. */
export interface TurnRef {
  readonly generation: number;
  readonly conversationId: string;
  readonly requestId: string | number;
}

/** A conversation in the core: the id the core gave it, and the core process that holds it. */
export interface ConversationRef {
  readonly generation: number;
  readonly id: string;
}

/** What a chat session needs from the editor. Passed in, so the session can be tested alone. */
export interface ChatSessionDependencies {
  /** Returns the running core, starting it when needed. */
  readonly core: { session(): Promise<CoreSession> };
  /**
   * Reads the saved key in use with its address and its model, as one: a
   * key is never read apart from the address it is for. Nothing when no key
   * is in use.
   */
  readonly readModel: () => PromiseLike<SetModelParams | undefined>;
  /** Milliseconds on a clock that only moves forward. By default the system's. */
  readonly elapsed?: () => number;
  /**
   * The level the person chose for a model, read together with the model
   * itself, so that a choice made while a message waits goes with the next
   * one. Without a level none is sent, and the model's own default holds.
   */
  readonly level?: (model: SetModelParams) => EffortLevel | undefined;
}

/** The words for a failure of the model, by the kind the core names it with. */
export function failureWords(kind: string): string {
  return MESSAGE_BY_FAILURE_KIND.get(kind) ?? 'The model request failed.';
}

const NOT_SAVED: readonly NotSavedReason[] = [
  'not-configured',
  'unavailable',
  'taken',
  'setting',
  'too-large',
  'full',
  'failed',
];

/** Why a conversation is not saved, as the core told it, when it is one of the reasons known. */
/** What the person wrote in place of a yes, when what was decided holds it. */
function saidOf(decision: unknown): string | undefined {
  if (typeof decision !== 'object' || decision === null) {
    return undefined;
  }
  const { said } = decision as { readonly said?: unknown };
  return typeof said === 'string' ? said : undefined;
}

function readNotSaved(value: unknown): NotSavedReason | undefined {
  return NOT_SAVED.find((reason) => reason === value);
}

/** The id of a saved chat the core told, when it has the form of one. */
function readChatId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? value : undefined;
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
function unavailableWords(data: unknown): string {
  const why = (data as { why?: unknown } | undefined)?.why;
  switch (why) {
    case 'missing':
      return 'This chat is no longer saved.';
    case 'damaged':
      return 'This saved chat is damaged and cannot be opened.';
    case 'too-large':
      return 'This saved chat is too large to open.';
    case 'busy':
      return 'The saved chats are busy. Try again in a moment.';
    default:
      return 'The saved chat could not be opened.';
  }
}

/** One step of the model's thinking during a reply, as the core tells it. */
export type ThinkingStep =
  | { readonly block: number; readonly step: 'start' }
  | { readonly block: number; readonly step: 'text'; readonly text: string }
  /** With the time the core measured for this stretch of thinking. */
  | { readonly block: number; readonly step: 'end'; readonly elapsedMs: number };

/** Where the drawings of a reply are drawn. */
export interface DrawingPlace {
  /** Resolves with what is wrong with those that could not be drawn. */
  readonly check: (drawings: readonly Drawing[]) => Promise<readonly DrawingProblem[]>;
  /** Told that the model corrected one. */
  readonly redrawn: (was: Drawing, now: Drawing) => void;
}

interface ReplyListener {
  readonly onText: (text: string) => void;
  readonly onThinking: ((step: ThinkingStep) => void) | undefined;
  readonly onTool: ((step: ToolStep) => void) | undefined;
  readonly onChange: ((question: ChangeQuestion) => Promise<ChangeDecision>) | undefined;
  readonly onCommand:
    ((question: CommandQuestion) => Promise<ApprovalAnswer | CommandDecision>) | undefined;
  readonly onSaved: ((chatId: string) => void) | undefined;
  readonly onAdded: ((message: number, state: AddedState) => void) | undefined;
  readonly drawings: DrawingPlace | undefined;
  /** Tells the core which drawings could not be drawn. */
  readonly drawn: (params: ChatDrawnParams) => void;
  /** Tells the core what was decided about a change that waits. */
  readonly answer: (params: ChatApproveParams) => void;
  /** Whether the request still waits for its answer. Nothing is passed on after that. */
  readonly waiting: () => boolean;
}

/** How a reply ended, and where the conversation's context stands if the core said. */
export interface ReplyEnd extends Partial<RequestTiming> {
  readonly stopReason: StopReason;
  readonly context?: ContextSize;
  /** What the turn changed in the files that the core can put back. */
  readonly changes?: ChangedByTurn;
  /** The turn in the core, when it changed files: what they were can be asked for by it. */
  readonly turn?: TurnRef;
  /** The saved chat the conversation is kept in, once it has one. */
  readonly chatId?: string;
  /** Why the conversation is not saved, when it is not. */
  readonly notSaved?: NotSavedReason;
  /** The project rules the model was given for the turn, when there are any. */
  readonly rules?: RulesInUse;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The context size from an answer of the core, if it has the expected shape. */
function readContext(value: unknown): ContextSize | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { usedTokens, limitTokens } = value as { usedTokens?: unknown; limitTokens?: unknown };
  if (!isCount(usedTokens)) {
    return undefined;
  }
  return { usedTokens, ...(isCount(limitTokens) && limitTokens > 0 ? { limitTokens } : {}) };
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

function toChatError(error: unknown): ChatError {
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

/** What one chat holds while it sends: one reply at a time in each chat. */
interface LineState {
  conversation: ConversationRef | undefined;
  active: { readonly session: CoreSession; readonly id: RequestId } | undefined;
  /** The run of the core its last message was sent to. */
  session?: CoreSession;
  sending: boolean;
  /** Settles when the send that is running has ended. */
  sendDone: Promise<void>;
  /** Settles when the message of that send has left, or will not leave any more. */
  sendLeft: Promise<void>;
  cancelRequested: boolean;
}

const newLine = (conversation?: ConversationRef): LineState => ({
  conversation,
  active: undefined,
  sending: false,
  sendDone: Promise.resolve(),
  sendLeft: Promise.resolve(),
  cancelRequested: false,
});

/** The parameters of `send` after the text: how the pieces of the reply are passed on. */
type SendRest = [
  onText: (text: string) => void,
  onThinking?: (step: ThinkingStep) => void,
  onTool?: (step: ToolStep) => void,
  onChange?: (question: ChangeQuestion) => Promise<ChangeDecision>,
  onCommand?: (question: CommandQuestion) => Promise<ApprovalAnswer | CommandDecision>,
  /** Told the saved chat the reply is kept in, once its saving began. */
  onSaved?: (chatId: string) => void,
  /** Told what became of a message sent with `add`, by its number. */
  onAdded?: (message: number, state: AddedState) => void,
  /** The number of the message this text was sent with before, when the model kept it for later. */
  kept?: number,
  /** Without it, nobody can tell whether a drawing came out. */
  drawings?: DrawingPlace,
];

/**
 * One chat of the window: its conversation in the core, and the reply it
 * writes. Chats send at the same time, each one reply at a time.
 */
export interface ChatLine {
  /** The conversation in the core, once the first message began one. */
  readonly conversation: ConversationRef | undefined;
  /** Whether a reply of this chat is being written. */
  readonly sending: boolean;
  /** As `ChatSession.send`, in this chat. */
  send(text: string, ...rest: SendRest): Promise<ReplyEnd>;
  /** Stops the reply of this chat, also before the message has left. */
  cancel(): void;
  /**
   * Sends one more message into the reply that is being written. Gives its
   * number, or nothing when the core did not take it: the reply had ended,
   * or its own message never left. It is never sent twice.
   */
  add(text: string): Promise<number | undefined>;
  /**
   * Takes back a message sent with `add`, also one that is kept for later
   * once the reply has ended. Gives whether the model had not begun on it.
   */
  take(message: number): Promise<boolean>;
}

/**
 * Sends chat messages to the core and passes the pieces of each reply on. It
 * tells the core which model to use whenever the settings, the key or the
 * core process have changed, one chat at a time: the model a message is
 * sent with is the one set just before it.
 *
 * Each chat is a `ChatLine`, which holds the id of its conversation in the
 * core. A core that had to be started again has lost the conversation, so
 * a message to it is refused. Only a new conversation can be begun there.
 * `send`, `cancel`, `setAside` and `resume` act on the chat the window shows.
 */
export class ChatSession {
  readonly #dependencies: ChatSessionDependencies;
  readonly #listeners = new Map<RequestId, ReplyListener>();
  #applied: { readonly generation: number; readonly fingerprint: string } | undefined;
  /** The model is set and the message sent in one go, one chat after another. */
  #handing: Promise<unknown> = Promise.resolve();
  /** The chat the window shows. */
  #current: LineState = newLine();
  /** The chats whose reply is being written. */
  readonly #sendingLines = new Set<LineState>();
  /** The saved chats the engine's lists gave, and the engine run that gave them. */
  #listed: { readonly generation: number; readonly chats: Set<string> } | undefined;

  constructor(dependencies: ChatSessionDependencies) {
    this.#dependencies = dependencies;
  }

  /** A chat of its own, beside the one the window shows: in a conversation, or one to begin. */
  chat(conversation?: ConversationRef): ChatLine {
    return this.#lineOf(newLine(conversation));
  }

  #lineOf(state: LineState): ChatLine {
    return {
      get conversation() {
        return state.conversation;
      },
      get sending() {
        return state.sending;
      },
      send: (text, ...rest) => this.#sendOn(state, text, rest),
      cancel: () => {
        this.#cancelLine(state);
      },
      add: async (text) => {
        await state.sendLeft;
        const { active, conversation } = state;
        if (active === undefined || conversation === undefined) {
          return undefined;
        }
        const params: ChatAddParams = { conversationId: conversation.id, text };
        const answer = await active.session.connection
          .request(CHAT_ADD_METHOD, params)
          .catch(() => undefined);
        return isChatAddResult(answer) ? answer.message : undefined;
      },
      take: async (message) => {
        await state.sendLeft;
        const { conversation, session } = state;
        if (conversation === undefined || session?.generation !== conversation.generation) {
          return false;
        }
        const params: ChatTakeParams = { conversationId: conversation.id, message };
        const answer = await session.connection
          .request(CHAT_TAKE_METHOD, params)
          .catch(() => undefined);
        return isChatTakeResult(answer) && answer.taken;
      },
    };
  }

  /** Routes a notification from the core to the request it belongs to. */
  handleNotification(notification: NotificationMessage): void {
    if (notification.method === CHAT_THINKING_METHOD) {
      const step = notification.params;
      if (isChatThinkingParams(step)) {
        this.#listenerOf(step.requestId)?.onThinking?.(
          step.step === 'text'
            ? { block: step.block, step: 'text', text: step.text }
            : step.step === 'end'
              ? { block: step.block, step: 'end', elapsedMs: step.elapsedMs }
              : { block: step.block, step: 'start' },
        );
      }
      return;
    }
    if (notification.method === CHAT_SAVED_METHOD) {
      const told = notification.params;
      if (isChatSavedParams(told)) {
        this.#listenerOf(told.requestId)?.onSaved?.(told.chatId);
      }
      return;
    }
    if (notification.method === CHAT_ADDED_METHOD) {
      const told = notification.params;
      if (isChatAddedParams(told)) {
        this.#listenerOf(told.requestId)?.onAdded?.(told.message, told.state);
      }
      return;
    }
    if (notification.method === CHAT_DRAWINGS_METHOD) {
      const asked = notification.params;
      const listener = isChatDrawingsParams(asked) ? this.#listenerOf(asked.requestId) : undefined;
      if (isChatDrawingsParams(asked) && listener !== undefined) {
        const { check, drawings } = asked;
        void Promise.resolve(listener.drawings?.check(drawings) ?? [])
          .catch(() => [])
          .then((problems) => {
            listener.drawn({ check, problems });
          });
      }
      return;
    }
    if (notification.method === CHAT_REDRAWN_METHOD) {
      const told = notification.params;
      if (isChatRedrawnParams(told)) {
        this.#listenerOf(told.requestId)?.drawings?.redrawn(told.was, told.now);
      }
      return;
    }
    if (notification.method === CHAT_TOOL_METHOD) {
      const told = notification.params;
      if (isChatToolParams(told)) {
        // Without the id of the request, which the listener was found by.
        const { requestId, ...step } = told;
        this.#listenerOf(requestId)?.onTool?.(step);
      }
      return;
    }
    if (notification.method === CHAT_APPROVAL_METHOD) {
      const asked = notification.params;
      // A change to a file, or a command: whoever decides about it is asked.
      let decide: (
        listener: ReplyListener,
      ) => Promise<ApprovalAnswer | CommandDecision> | undefined;
      if (isChatApprovalParams(asked)) {
        const { call, name, change, mustAsk, wanted } = asked;
        decide = (listener) => listener.onChange?.({ call, name, change, mustAsk, wanted });
      } else if (isChatCommandApprovalParams(asked)) {
        const { call, name, command, mustAsk, wanted } = asked;
        decide = (listener) => listener.onCommand?.({ call, name, command, mustAsk, wanted });
      } else {
        return;
      }
      const listener = this.#listenerOf(asked.requestId);
      if (listener === undefined) {
        return;
      }
      const { approval } = asked;
      // The core waits for an answer to everything it asks about. Where
      // nothing decides, or deciding fails, the answer is that it is not done.
      const refuse = (): ApprovalAnswer => 'refuse';
      const deciding = Promise.resolve()
        .then(() => decide(listener) ?? refuse())
        .catch(refuse);
      void deciding.then((decision) => {
        // Whatever was decided, the core is given one of its own answers:
        // any other would be turned away, and the change would go on waiting.
        // A change decided after its request ended is not made.
        if (typeof decision === 'string') {
          listener.answer({
            approval,
            decision:
              listener.waiting() && APPROVAL_ANSWERS.includes(decision) ? decision : refuse(),
          });
          return;
        }
        if ('unsaved' in decision) {
          listener.answer({ approval, decision: 'unsaved', unsaved: decision.unsaved });
          return;
        }
        // The person answered with a message. Nothing is accepted here: the
        // core has their words read, as many as it takes.
        const said = saidOf(decision);
        listener.answer({
          approval,
          decision: refuse(),
          ...(listener.waiting() && said !== undefined
            ? { said: said.slice(0, MAX_APPROVE_SAID) }
            : {}),
        });
      });
      return;
    }
    if (notification.method !== CHAT_DELTA_METHOD) {
      return;
    }
    const params = notification.params as Partial<ChatDeltaParams> | undefined;
    if (params?.requestId !== undefined && typeof params.text === 'string') {
      this.#listenerOf(params.requestId)?.onText(params.text);
    }
  }

  /**
   * The listener of a request that still waits for its answer. The listener
   * is removed a moment after the answer is read, so a piece that arrives
   * right behind the answer is refused here.
   */
  #listenerOf(id: RequestId): ReplyListener | undefined {
    const listener = this.#listeners.get(id);
    return listener?.waiting() === true ? listener : undefined;
  }

  /**
   * The levels of the model in use: none when no key is in use, and nothing
   * when they are not known, as when the core cannot be reached. The model
   * is set the same way a message sets it, in turn with the messages of
   * every chat, so the answer is about the model the next message uses.
   */
  async effortLevels(): Promise<readonly EffortLevel[] | undefined> {
    try {
      const { core, readModel } = this.#dependencies;
      const params = await readModel();
      if (params === undefined) {
        return [];
      }
      const session = await core.session();
      const asked = this.#handing.then(async () => {
        const fingerprint = JSON.stringify(params);
        if (
          this.#applied?.generation !== session.generation ||
          this.#applied.fingerprint !== fingerprint
        ) {
          await session.connection.request(SET_MODEL_METHOD, params);
          this.#applied = { generation: session.generation, fingerprint };
        }
        // Out of the turn once it has left: the core reads which model is in
        // use as the question arrives, so a message after it need not wait
        // for the provider's answer about the model.
        return { answer: session.connection.request(EFFORT_LEVELS_METHOD) };
      });
      this.#handing = asked.catch(() => undefined);
      const answer = await (await asked).answer;
      return isEffortLevelsResult(answer) ? answer.levels : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Sends one message and resolves when the reply has ended. A send that is
   * cancelled before the message has left resolves with `cancelled`, and
   * nothing is sent.
   *
   * @param onChange Decides what the core is answered about a change it
   *   wants to make. Without it every change is refused. It is not told
   *   when the reply ends: the caller ends its own waiting on every way
   *   this method returns or throws.
   * @param onCommand Decides the same about a command the core wants to
   *   run. Without it every command is refused.
   * @throws ChatError with a message for the person using the editor.
   */
  send(text: string, ...rest: SendRest): Promise<ReplyEnd> {
    return this.#sendOn(this.#current, text, rest);
  }

  async #sendOn(
    line: LineState,
    text: string,
    [onText, onThinking, onTool, onChange, onCommand, onSaved, onAdded, kept, drawings]: SendRest,
  ): Promise<ReplyEnd> {
    // One reply at a time in a chat: its conversation takes one turn at a time.
    if (line.sending) {
      throw new ChatError('A reply is still being written. Wait for it or stop it first.');
    }
    line.sending = true;
    line.cancelRequested = false;
    this.#sendingLines.add(line);
    // Read through a function: the flag changes while this waits, which the
    // type checker cannot see.
    const cancelled = (): boolean => line.cancelRequested;
    // The person waits from here on, also while the core starts and the
    // model is chosen. The core is told how long, and adds it to its own time.
    const clock = this.#dependencies.elapsed ?? (() => performance.now());
    const accepted = clock();
    let turn: TurnRef | undefined;
    let ended!: () => void;
    line.sendDone = new Promise((resolve) => {
      ended = resolve;
    });
    let left!: () => void;
    line.sendLeft = new Promise((resolve) => {
      left = resolve;
    });
    try {
      const { core, readModel } = this.#dependencies;
      const params = await readModel();
      if (params === undefined) {
        throw new ChatError(
          'No API key is in use. Add one, or choose one, with the key button at the top of the panel.',
        );
      }
      const effort = this.#dependencies.level?.(params);
      if (cancelled()) {
        return { stopReason: 'cancelled' };
      }
      const session = await core.session();
      if (cancelled()) {
        return { stopReason: 'cancelled' };
      }
      // The model is set and the message sent in one go: another chat sets
      // its model only after this message has left with this one.
      const handed = this.#handing.then(async () => {
        if (cancelled()) {
          return undefined;
        }
        const fingerprint = JSON.stringify(params);
        if (
          this.#applied?.generation !== session.generation ||
          this.#applied.fingerprint !== fingerprint
        ) {
          await session.connection.request(SET_MODEL_METHOD, params);
          this.#applied = { generation: session.generation, fingerprint };
        }
        if (cancelled()) {
          return undefined;
        }
        if (
          line.conversation !== undefined &&
          line.conversation.generation !== session.generation
        ) {
          throw new ConversationLostError();
        }
        if (line.conversation === undefined) {
          const created = await session.connection.request(CONVERSATION_CREATE_METHOD);
          if (!isConversationCreateResult(created)) {
            throw new ChatError('The core did not start a conversation.');
          }
          line.conversation = { generation: session.generation, id: created.conversationId };
        }
        if (cancelled()) {
          return undefined;
        }
        const conversation = line.conversation;
        const chat: ChatSendParams = {
          conversationId: conversation.id,
          text,
          waitedMs: Math.max(0, Math.floor(clock() - accepted)),
          ...(effort === undefined ? {} : { effort }),
        };
        if (kept !== undefined) {
          // It starts now, so the core lets go of it first. Its words go with
          // this message, whatever the core still had of it.
          const taken: ChatTakeParams = {
            conversationId: conversation.id,
            message: kept,
            starts: true,
          };
          session.connection.request(CHAT_TAKE_METHOD, taken).catch(() => undefined);
        }
        return session.connection.send(CHAT_SEND_METHOD, chat);
      });
      this.#handing = handed.catch(() => undefined);
      const sent = await handed;
      if (sent === undefined) {
        return { stopReason: 'cancelled' };
      }
      this.#listeners.set(sent.id, {
        onText,
        onThinking,
        onTool,
        onChange,
        onCommand,
        onSaved,
        onAdded,
        drawings,
        drawn: (params) => {
          session.connection.request(CHAT_DRAWN_METHOD, params).catch(() => undefined);
        },
        answer: (params) => {
          // The wait may have ended meanwhile, with the turn: the core then
          // says that it knows no such change, and nothing is lost by that.
          session.connection.request(CHAT_APPROVE_METHOD, params).catch(() => undefined);
        },
        waiting: () => session.connection.isWaiting(sent.id),
      });
      line.active = { session, id: sent.id };
      line.session = session;
      left();
      if (sent.id !== null && line.conversation !== undefined) {
        const { generation, id: conversationId } = line.conversation;
        turn = { generation, conversationId, requestId: sent.id };
      }
      // A stop asked for while the message was handed over reaches it now.
      if (cancelled()) {
        this.#cancelLine(line);
      }
      try {
        const result = (await sent.response) as ChatSendResult;
        const context = readContext(result.context);
        const changes = readChangedByTurn(result.changes);
        const chatId = readChatId(result.chatId);
        const notSaved = readNotSaved(result.notSaved);
        const rules = isRulesInUse(result.rules) ? result.rules : undefined;
        return {
          ...(rules === undefined ? {} : { rules }),
          ...(notSaved === undefined ? {} : { notSaved }),
          ...(changes === undefined ? {} : { changes }),
          ...(changes === undefined || turn === undefined ? {} : { turn }),
          ...(chatId === undefined ? {} : { chatId }),
          stopReason: result.stopReason,
          ...readRequestTiming(result),
          ...(context === undefined ? {} : { context }),
        };
      } finally {
        this.#listeners.delete(sent.id);
        line.active = undefined;
      }
    } catch (error) {
      const failed = toChatError(error);
      if (failed.changes !== undefined) {
        failed.turn = turn;
      }
      throw failed;
    } finally {
      line.sending = false;
      this.#sendingLines.delete(line);
      left();
      ended();
    }
  }

  /**
   * A page of the chats the core saved for this workspace, the latest
   * first. Nothing when the core saves no chats.
   *
   * @throws ChatError when the core could not list them.
   */
  async listSaved(after?: ChatsCursor): Promise<ChatsListResult | undefined> {
    try {
      const session = await this.#dependencies.core.session();
      const params: ChatsListParams = after === undefined ? {} : { after };
      const listed = await session.connection.request(CHATS_LIST_METHOD, params);
      if (!isChatsListResult(listed)) {
        throw new ChatError('The core did not list the saved chats.');
      }
      this.#remember(session, listed);
      return listed;
    } catch (error) {
      if (error instanceof RpcError && error.code === CoreErrorCode.SavedChatsOff) {
        return undefined;
      }
      throw toChatError(error);
    }
  }

  /**
   * Deletes a saved chat. A chat that is a conversation of this window ends
   * with it in the core.
   *
   * @throws ChatError when the chat could not be deleted, in words for the person.
   */
  async deleteSaved(chatId: string): Promise<void> {
    try {
      const session = await this.#dependencies.core.session();
      await this.#lookUp(session, chatId);
      const params: ChatsDeleteParams = { chatId };
      await session.connection.request(CHATS_DELETE_METHOD, params);
    } catch (error) {
      if (error instanceof RpcError && error.code === CoreErrorCode.SavedChatInUse) {
        throw new ChatError(
          'This chat is writing a reply. Stop it or wait for it, then delete it.',
        );
      }
      if (error instanceof RpcError && error.code === CoreErrorCode.SavedChatUnavailable) {
        throw new ChatError(
          (error.data as { why?: unknown } | undefined)?.why === 'busy'
            ? 'The saved chats are busy. Try again in a moment.'
            : 'The chat could not be deleted.',
        );
      }
      throw toChatError(error);
    }
  }

  /**
   * Opens a saved chat as a conversation of the core, without making it the
   * current one: `resume` does that.
   *
   * @throws ChatError when the chat could not be opened.
   */
  async openSaved(
    chatId: string,
  ): Promise<{ readonly conversation: ConversationRef; readonly opened: ChatsOpenResult }> {
    try {
      const session = await this.#dependencies.core.session();
      await this.#lookUp(session, chatId);
      const params: ChatsOpenParams = { chatId };
      const opened = await session.connection.request(CHATS_OPEN_METHOD, params);
      if (!isChatsOpenResult(opened)) {
        throw new ChatError('The core did not open the saved chat.');
      }
      return {
        conversation: { generation: session.generation, id: opened.conversationId },
        opened,
      };
    } catch (error) {
      if (error instanceof RpcError && error.code === CoreErrorCode.SavedChatUnavailable) {
        throw new ChatError(unavailableWords(error.data));
      }
      const named = (error instanceof RpcError ? error.data : undefined) as
        { conversationId?: unknown } | undefined;
      if (
        error instanceof RpcError &&
        error.code === CoreErrorCode.SavedChatInUse &&
        typeof named?.conversationId === 'string'
      ) {
        throw new SavedChatInUseError(named.conversationId);
      }
      throw toChatError(error);
    }
  }

  /**
   * Asks the core to let go of a conversation that is no longer needed: its
   * saved chat stays and opens again. A core that restarted since has
   * already let go of it.
   *
   * @throws ChatError when a reply is being written in it, or the core refused.
   */
  async close(conversation: ConversationRef): Promise<void> {
    try {
      const session = await this.#dependencies.core.session();
      if (session.generation !== conversation.generation) {
        return;
      }
      const params: ChatCloseParams = { conversationId: conversation.id };
      await session.connection.request(CHAT_CLOSE_METHOD, params);
    } catch (error) {
      throw toChatError(error);
    }
  }

  /**
   * Asks the core which files a turn changed, by how many lines, and what is
   * there now. Nothing is changed by asking, and a later reply may run.
   *
   * @throws ChatError when the core that knew the turn has stopped since, or
   *   keeps nothing of the turn.
   */
  async review(turn: TurnRef): Promise<ChatTurnReviewResult> {
    const review = await this.#askOf(turn, CHAT_TURN_REVIEW_METHOD);
    if (!isChatTurnReviewResult(review)) {
      throw new ChatError('The core did not say what the reply changed.');
    }
    return review;
  }

  /**
   * Asks the core what one file of a turn held before it, as `review` named it.
   *
   * @throws ChatError as `review` does, and when the file is not given.
   */
  async turnFile(turn: TurnRef, root: string, path: string): Promise<Uint8Array> {
    const file = await this.#askOf(turn, CHAT_TURN_FILE_METHOD, { root, path });
    if (!isChatTurnFileResult(file)) {
      throw new ChatError('The core did not give what the file held before.');
    }
    return Buffer.from(file.content, 'base64');
  }

  /**
   * Asks the core which lines a turn changed in one file, as `review` named it.
   *
   * @throws ChatError as `review` does, and when the lines are not given.
   */
  async turnLines(turn: TurnRef, root: string, path: string): Promise<ChatTurnLinesResult> {
    const lines = await this.#askOf(turn, CHAT_TURN_LINES_METHOD, { root, path });
    if (!isChatTurnLinesResult(lines)) {
      throw new ChatError('The core did not give the lines the reply changed.');
    }
    return lines;
  }

  /** Asks the core about a turn, or one file of it, when it is still the core that knew the turn. */
  async #askOf(
    { generation, conversationId, requestId }: TurnRef,
    method: string,
    file?: Pick<ChatTurnFileParams, 'root' | 'path'>,
  ): Promise<unknown> {
    try {
      const session = await this.#dependencies.core.session();
      if (session.generation !== generation) {
        throw new ChatError(
          "iCode's engine restarted since, and no longer knows what this reply changed.",
        );
      }
      const params: ChatTurnParams = { conversationId, requestId, ...file };
      return await session.connection.request(method, params);
    } catch (error) {
      throw toChatError(error);
    }
  }

  /**
   * Stops the reply that is being written, waits until its send has ended,
   * and sets the current conversation aside. The next message begins a new
   * conversation. Resolves with the conversation that was set aside, or
   * undefined when none had begun.
   */
  async setAside(): Promise<ConversationRef | undefined> {
    await this.#settle();
    const current = this.#current.conversation;
    this.#current = newLine();
    return current;
  }

  /**
   * Makes a conversation that was set aside the current one again, after
   * stopping any reply. Nothing is sent to the model and the core is not
   * asked. Whether the core still holds the conversation is checked when a
   * message is sent, however the conversation was reached.
   */
  async resume(conversation: ConversationRef | undefined): Promise<void> {
    await this.#settle();
    this.#current = newLine(conversation);
  }

  /** Stops the running send of the chat the window shows, if any, and waits until it has ended. */
  async #settle(): Promise<void> {
    const line = this.#current;
    this.#cancelLine(line);
    await line.sendDone;
    if (line.sending) {
      throw new ChatError('A reply is still being written. Wait for it or stop it first.');
    }
  }

  /** Notes the chats a list of the engine gave. */
  #remember(session: CoreSession, listed: ChatsListResult): void {
    if (this.#listed?.generation !== session.generation) {
      this.#listed = { generation: session.generation, chats: new Set() };
    }
    for (const chat of listed.chats) {
      this.#listed.chats.add(chat.chatId);
    }
  }

  /**
   * The engine opens and deletes only the saved chats its lists gave. A chat
   * known from before the engine restarted is looked up in the new engine's
   * list first, page by page, until it is found or the list ends.
   */
  async #lookUp(session: CoreSession, chatId: string): Promise<void> {
    let after: ChatsCursor | undefined;
    while (this.#listed?.generation !== session.generation || !this.#listed.chats.has(chatId)) {
      const params: ChatsListParams = after === undefined ? {} : { after };
      const listed = await session.connection.request(CHATS_LIST_METHOD, params);
      if (!isChatsListResult(listed)) {
        return;
      }
      this.#remember(session, listed);
      if (listed.next === undefined) {
        return;
      }
      after = listed.next;
    }
  }

  /**
   * Stops the reply that is being written in the chat the window shows. It
   * also works before the message has left, while the key is read or the
   * core is starting.
   */
  cancel(): void {
    this.#cancelLine(this.#current);
  }

  #cancelLine(line: LineState): void {
    if (!line.sending) {
      return;
    }
    line.cancelRequested = true;
    if (line.active !== undefined) {
      const params: CancelParams = { id: line.active.id };
      line.active.session.connection.notify(CANCEL_METHOD, params);
    }
  }
}
