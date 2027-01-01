import {
  CANCEL_METHOD,
  CHAT_APPROVAL_METHOD,
  CHAT_APPROVE_METHOD,
  CHAT_ADD_METHOD,
  CHAT_ADDED_METHOD,
  CHAT_TAKE_METHOD,
  type AddedState,
  type ChatAddResult,
  type ChatAddedParams,
  type ChatTakeResult,
  isChatAddParams,
  isChatTakeParams,
  CHAT_CLOSE_METHOD,
  CHAT_TURN_FILE_METHOD,
  CHAT_TURN_LINES_METHOD,
  CHAT_TURN_REVIEW_METHOD,
  type ChatTurnFileResult,
  type ChatTurnParams,
  type ChatTurnReviewResult,
  type ReviewFile,
  isChatCloseParams,
  isChatTurnFileParams,
  isChatTurnParams,
  CHAT_DELTA_METHOD,
  CHAT_DRAWINGS_METHOD,
  CHAT_DRAWN_METHOD,
  CHAT_REDRAWN_METHOD,
  CHAT_THINKING_METHOD,
  CHAT_SAVED_METHOD,
  CHAT_TOOL_METHOD,
  type ChatSavedParams,
  CHAT_SEND_METHOD,
  CHATS_DELETE_METHOD,
  CHATS_LIST_METHOD,
  CHATS_OPEN_METHOD,
  type ChatsListResult,
  type NotSavedReason,
  type RulesInUse,
  type ChatsOpenResult,
  CONVERSATION_CREATE_METHOD,
  type ChatApprovalParams,
  type ChatCommandApprovalParams,
  type ProposedCommand,
  type ChatDeltaParams,
  type ChangedByTurn,
  type ChatSendResult,
  type ChatThinkingParams,
  type ChatToolParams,
  type ContextSize,
  type ConversationCreateResult,
  CoreErrorCode,
  ErrorCode,
  INITIALIZE_METHOD,
  type InitializeResult,
  LineDecoder,
  MAX_LIVE_OUTPUT_CHARS,
  MAX_CHANGE_PATH,
  MAX_NAMED_FILES,
  MAX_WRITING_TAIL_CHARS,
  isPathFromFolder,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_TOOL_WORDS,
  type Message,
  type ModelRequestFailedData,
  type NotificationMessage,
  PROTOCOL_VERSION,
  type PeerInfo,
  type ProposedChange,
  ProtocolError,
  type RequestId,
  type RequestMessage,
  type RequestTiming,
  SET_MODEL_METHOD,
  LIST_MODELS_METHOD,
  EFFORT_LEVELS_METHOD,
  type EffortLevelsResult,
  type ChatDrawingsParams,
  type ChatRedrawnParams,
  type Drawing,
  type DrawingKind,
  type DrawingProblem,
  isChatDrawnParams,
  type ListModelsParams,
  type ListModelsResult,
  isListModelsParams,
  type SavedChats,
  type SetModelParams,
  type StopReason,
  type StorageConfig,
  type TokenUsage,
  type TurnFailedData,
  type WorkspaceConfig,
  encodeMessage,
  isCancelParams,
  isChatApproveParams,
  isChatSendParams,
  isChatsDeleteParams,
  isChatsListParams,
  isChatsOpenParams,
  readWaitedMs,
  readEffort,
  wholeChange,
  wholeCommand,
  isInitializeParams,
  isNotification,
  isRequest,
  isSetModelParams,
  isSupportedVersion,
  parseMessage,
} from '@icode/protocol';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as otherWork } from 'node:timers/promises';
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type LoopBounds,
  type LoopEvent,
  type Tool,
  runTurn,
} from './loop/agentLoop.js';
import { type AboutToDo, isPlainYes, readAnswer, readRequest } from './approval/answerReader.js';
import { type ChatPlace, ChatSaver, type EndOfTurn } from './chats/chatSaving.js';
import { ChatFile, openChatGroup, refusalOf } from './chats/chatFile.js';
import { deleteChat as deleteChatFile, listChats as listChatFiles } from './chats/chatFolder.js';
import { ChatLocks } from './chats/chatLock.js';
import {
  type NestedRules,
  type ProjectRules,
  rulesInUse,
  rulesNoteFor,
} from './context/projectRules.js';
import { pastEntries } from './chats/savedChatsView.js';
import { leadFor } from './context/shortening.js';
import { Conversation, type Written, personsWords } from './context/conversation.js';
import { takenBackNote } from './loop/keptMessages.js';
import { SentMessages, doNextTool } from './loop/sentMessages.js';
import {
  INTERNAL_FAILURE,
  type Redrawn,
  type RequestDescription,
  type ToolFact,
} from './chats/sessionRecords.js';
import { messagesForRequest } from './chats/rebuiltChat.js';
import { ModelListError } from './providers/modelList.js';
import { shownReason } from './providers/modelErrors.js';
import type { FileName, KeptReply, TurnChanges } from './changes/turnChanges.js';
import {
  type KeptSides,
  NOT_OF_TURN,
  NOT_THERE_BEFORE,
  type TurnSides,
  beforeOf,
  changeOf,
  changedLinesOf,
  countOf,
  nowAt,
} from './changes/turnReview.js';
import {
  type ChatMessage,
  type Effort,
  type Model,
  ModelConfigError,
  ModelError,
  type ModelLimits,
  checkedLimits,
  checkedUsage,
  isCount,
} from './providers/model.js';
import { oneLine } from './tools/oneLine.js';
import { StorageRefused } from './storage.js';
import { isToolName } from './tools/tools.js';

/** The name a turn is kept under: the id of its request, a text and a number apart. */
const turnKey = (id: RequestId): string => JSON.stringify(id);

/** The folder for snapshots of workspaces, inside the storage the client gave. */
export const SNAPSHOT_FOLDER = 'snapshots';

/** The tools of a connection. */
export interface ToolSet {
  /** Their names, in the order they are offered. */
  readonly names: readonly string[];
  /**
   * Standing instructions for a model that is offered these tools: where
   * it works, and how the tools are meant. The same for every conversation.
   */
  readonly system?: string;
  /** Reads the project rules of the workspace as they are now. */
  rules?(): Promise<ProjectRules>;
  /** The rules of the folders below the roots, for one turn of a conversation. */
  nested?(rules: ProjectRules, conversation: Conversation): NestedRules;
  /**
   * The tools for one conversation. Each conversation has its own, since a
   * tool can keep what that conversation was shown.
   */
  forConversation(): ConversationTools;
  /** Ends what the tools still run in any conversation, when the engine ends. */
  close?(): Promise<void>;
}

/**
 * How long the answer to a turn waits to learn what the turn changed in
 * the files. When that takes longer, the answer says nothing of it.
 */
const CHANGES_WAIT_MS = { ended: 10_000, stopped: 2000 } as const;

/** What of the tools a connection can use. */
export interface ToolOffer {
  /**
   * Whether tools that change files are offered: the client shows a change
   * to the person and answers for them. Without that no change is ever made.
   */
  readonly changes: boolean;
  /**
   * Whether the tool that runs a command is offered: the client shows a
   * command to the person as well. Counts only together with `changes`.
   */
  readonly commands?: boolean;
  /**
   * A folder of iCode's own for snapshots of the workspace, as a whole
   * path, when the client gave a storage that can be used.
   */
  readonly snapshots?: string;
  /** The kinds of drawings the client draws in a reply. */
  readonly drawings?: readonly DrawingKind[];
  /**
   * The folder where iCode keeps its own files, as the client gave it: no
   * tool reaches it. Also when the saved chats in it could not be opened.
   */
  readonly storage?: string;
}

/**
 * How long a turn waits to learn whether its drawings came out. A client that
 * draws while the reply is written knows it at once: this is for one that has
 * the libraries to load first, or no longer answers.
 */
export const DRAWINGS_WAIT_MS = 30_000;

/** The tools of one conversation, and what they keep of its turns. */
export interface ConversationTools {
  readonly tools: readonly Tool[];
  /**
   * Ends what the tools of the conversation still run, when it ends: commands
   * that keep running. Gives whether any did.
   */
  end?(): Promise<boolean>;
  /**
   * What the tools keep of the changes a turn makes to files, when they
   * change files: told when a turn begins and ends.
   */
  readonly changes?: Pick<TurnChanges, 'begin' | 'end'> & {
    /** The files a turn changed, once it has ended. */
    files(turn: string): KeptReply['files'] | Promise<KeptReply['files']>;
    /** What those files, or one of them, held before the turn and when it had ended. */
    sides?(turn: string, only?: FileName): Promise<TurnSides | undefined>;
  };
}

export interface ServerOptions {
  /** Text from the client, in chunks of any size. */
  readonly input: AsyncIterable<string>;
  /**
   * Sends text to the client. Only protocol messages are written here. When
   * it returns a promise, the next write waits for it, so a slow client slows
   * the core down and output does not pile up in memory.
   */
  readonly write: (text: string) => void | Promise<void>;
  /** The model to use until the client chooses one. */
  readonly model?: Model;
  /**
   * Builds the model a client asks for with `model/set`. Without it the
   * request is not offered. It throws a `ModelConfigError` to refuse the
   * parameters with a reason the client may see. Any other failure is
   * reported without its message, which could contain the parameters.
   */
  readonly createModel?: (params: SetModelParams) => Model;
  /**
   * Asks a provider which models a key can use, for `model/list`. Without
   * it the request is not offered. It rejects with a `ModelListError` whose
   * words the client may see. Any other failure is reported without its
   * message, which could contain the parameters. It ends soon after the
   * signal is aborted.
   */
  readonly listModels?: (
    params: ListModelsParams,
    signal: AbortSignal,
  ) => Promise<ListModelsResult>;
  /**
   * The tools a model may ask for, in the order they are offered. Without
   * any, a turn is one reply of the model.
   */
  readonly tools?: readonly Tool[];
  /**
   * Makes the tools that work in the workspace the client gives with
   * `initialize`. They are offered in place of `tools`. It rejects when the
   * workspace cannot be used, and then no tool is offered.
   */
  readonly openTools?: (workspace: WorkspaceConfig, offer: ToolOffer) => Promise<ToolSet>;
  /** Bounds of a turn that differ from the usual ones. */
  readonly bounds?: Partial<LoopBounds>;
  /** How long an answer waits to learn what its turn changed. By default `CHANGES_WAIT_MS`. */
  readonly changesWaitMs?: number;
  /** How long a turn waits to learn whether its drawings came out. By default `DRAWINGS_WAIT_MS`. */
  readonly drawingsWaitMs?: number;
  /** Names a new conversation. By default a random id. */
  readonly createConversationId?: () => string;
  readonly info: PeerInfo;
  /** Receives diagnostics. They never go to the client's stream. */
  readonly log?: (text: string) => void;
  /** The time in milliseconds. By default the system clock. */
  readonly now?: () => number;
  /** Milliseconds on a clock that only moves forward, for measuring how long things take. */
  readonly elapsed?: () => number;
  /** How long to wait for pending output after the client stops sending. */
  readonly shutdownTimeoutMs?: number;
}

/** Failures of a provider that can be gone a little later. */
const PASSING_FAILURES: ReadonlySet<string> = new Set(['rate_limit', 'overloaded', 'connection']);

/** How long a question about a model's limits waits after such a failure. */
const LIMITS_RETRY_MS = 60_000;

/** Resolves when the signal aborts. */
function whenAborted(signal: AbortSignal): Promise<'aborted'> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve('aborted');
    } else {
      signal.addEventListener(
        'abort',
        () => {
          resolve('aborted');
        },
        { once: true },
      );
    }
  });
}

/**
 * Words about a tool step as they are told to a client: on one line, and no
 * longer than they may be.
 */
function toolWords(text: string | undefined): string | undefined {
  return text === undefined ? undefined : oneLine(text, MAX_TOOL_WORDS);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The code of a failure, as the file system gives one, when it is text. */
function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Who a model is: what tells two apart, and the name it goes by, when it has
 * one. A named model is told apart by its name alone: the same model reached
 * through another server or provider is still the same model.
 */
interface Who {
  readonly key: string;
  readonly name?: string;
}

/** The most characters of a model name told in a note. */
const MAX_NOTED_NAME = 100;

/** Who a model chosen with `params` is. */
function whoFor(params: SetModelParams): Who {
  if (params.model !== undefined) {
    return { key: params.model, name: params.model };
  }
  return { key: JSON.stringify([params.provider, params.baseUrl ?? '']) };
}

/**
 * What a model is told when it goes on from replies another model wrote.
 * Without it, it reads those replies, and what they say was done, as its own.
 * Only the replies since the model last changed are the other model's: those
 * before were told apart by an earlier note.
 */
function switchNote(before: Who, now: Who): string {
  // Each name in quotes and cut short: a name is read as one name whatever it holds.
  const quoted = (name: string): string => JSON.stringify(name.slice(0, MAX_NOTED_NAME));
  const earlier =
    before.name === undefined ? 'another model' : `another model, ${quoted(before.name)}`;
  const you = now.name === undefined ? '' : ` You are ${quoted(now.name)}.`;
  return `[The model was changed. The assistant replies since the last change, or since the start when there was none, were written by ${earlier}, and so were the tool calls in them.${you}]`;
}

/**
 * Serves one client over a stream of protocol messages.
 *
 * Resolves when the client stops sending and pending work has settled.
 * Rejects when the connection itself fails: reading the input throws, or a
 * write does. In every case all running model requests are aborted first, and
 * nothing is written after a failed write.
 */
export async function serve(options: ServerOptions): Promise<void> {
  const { input, write, info, createModel, openTools } = options;
  const given = options.tools ?? [];
  /** The tools of this connection: those given, until a workspace is opened. */
  let toolSet: ToolSet = {
    names: given.map((tool) => tool.definition.name),
    forConversation: () => ({ tools: given }),
  };
  /** The tools of each conversation, made when it first needs them. */
  const toolsOf = new WeakMap<Conversation, ConversationTools>();
  /** The conversations whose saved chat is being deleted. No turn starts in them meanwhile. */
  const deleting = new WeakSet<Conversation>();
  /** The conversations whose turn reads the project rules before it begins. */
  const preparing = new WeakSet<Conversation>();
  let model = options.model;
  /** Who each model is. A model given by the options has no name. */
  const whoIs = new WeakMap<Model, Who>();
  if (options.model !== undefined) {
    whoIs.set(options.model, { key: JSON.stringify(['given']) });
  }
  /** Who wrote the last reply that each conversation kept. */
  const repliedBy = new WeakMap<Conversation, Who>();
  /** How a request to each model is described in a saved chat. */
  const described = new WeakMap<Model, RequestDescription>();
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
  const log = options.log ?? (() => undefined);
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5000;
  const decoder = new LineDecoder();
  const createConversationId = options.createConversationId ?? randomUUID;
  const running = new Map<RequestId, AbortController>();
  /** Whether the client shows a change to the person and answers for them. */
  let approvals = false;
  /** Whether the client sends messages while a reply is written, and starts what is kept as next. */
  let adds = false;
  /** The kinds of drawings the client draws. */
  let drawingKinds: readonly DrawingKind[] = [];
  /** The questions about drawings that wait for the client, each by its name. */
  const drawingChecks = new Map<string, (problems: readonly DrawingProblem[]) => void>();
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
  /** Has the model told something with the next message, also when the chat is opened again. */
  const tellNext = (conversation: Conversation, note: string): void => {
    conversation.note(note);
    void savers.get(conversation)?.saver.between(note);
  };
  /** Has the model told with the next message what the person took back since it was told last. */
  const noteTakenBack = (conversation: Conversation): void => {
    for (const number of sentOf(conversation).takenBack()) {
      tellNext(conversation, takenBackNote(number));
    }
  };
  /**
   * The changes that wait for the person, each by the name it was asked
   * under. A name is taken out the moment its wait ends, whatever ended it,
   * so an answer that comes after finds nothing.
   */
  const waiting = new Map<string, (decision: ApprovalDecision | 'read') => void>();
  /** The conversations of this client. They live as long as the connection. */
  const conversations = new Map<string, Conversation>();
  const tasks = new Set<Promise<void>>();
  /** Aborted when the connection can no longer be used. */
  const connection = new AbortController();
  const connectionClosed = whenAborted(connection.signal);
  let failure: { readonly error: unknown } | undefined;
  let initialized = false;
  /** Set from the moment a valid `initialize` is taken, so that there is one. */
  let initializing = false;

  const closeConnection = (error?: unknown): void => {
    if (error !== undefined) {
      failure ??= { error };
    }
    connection.abort();
    for (const controller of running.values()) {
      controller.abort();
    }
  };

  /** Writes are queued so that messages never interleave and each waits for the one before. */
  let lastWrite: Promise<void> = Promise.resolve();
  const send = (message: Message): Promise<unknown> => {
    if (connection.signal.aborted) {
      return Promise.resolve();
    }
    const written = lastWrite.then(async () => {
      if (!connection.signal.aborted) {
        await write(encodeMessage(message));
      }
    });
    lastWrite = written.catch((error: unknown) => {
      closeConnection(error);
    });
    // A caller never waits on a connection that has been closed.
    return Promise.race([lastWrite, connectionClosed]);
  };
  const reply = (id: RequestId, result: unknown): Promise<unknown> =>
    send({ jsonrpc: '2.0', id, result });
  const fail = (id: RequestId, code: number, message: string): Promise<unknown> =>
    send({ jsonrpc: '2.0', id, error: { code, message } });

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

  const initialize = async (request: RequestMessage): Promise<void> => {
    if (initialized || initializing) {
      void fail(request.id, CoreErrorCode.AlreadyInitialized, 'initialize was already called');
      return;
    }
    if (!isInitializeParams(request.params)) {
      void fail(
        request.id,
        ErrorCode.InvalidParams,
        'initialize needs a protocol version and a client',
      );
      return;
    }
    if (!isSupportedVersion(request.params.protocolVersion)) {
      void fail(
        request.id,
        CoreErrorCode.UnsupportedVersion,
        `protocol version ${String(request.params.protocolVersion)} is not supported, this core speaks version ${String(PROTOCOL_VERSION)}`,
      );
      return;
    }
    initializing = true;
    const savedChats = await openSavedChats(request.params.storage);
    drawingKinds = [...(request.params.drawings ?? [])];
    const workspace = request.params.workspace;
    if (workspace !== undefined && openTools !== undefined) {
      try {
        // Taken once: what was checked as text is what is passed on.
        toolSet = await openTools(
          {
            folders: [...workspace.folders],
            ...(workspace.searchProgram === undefined
              ? {}
              : { searchProgram: workspace.searchProgram }),
          },
          {
            changes: request.params.approvals === true,
            commands: request.params.approvals === true && request.params.commands === true,
            ...(drawingKinds.length === 0 ? {} : { drawings: drawingKinds }),
            ...(typeof request.params.storage?.root === 'string'
              ? { storage: request.params.storage.root }
              : {}),
            // Beside the saved chats, and only where those could be opened:
            // the storage is then one that was checked.
            ...(chats === undefined
              ? {}
              : { snapshots: join(chats.group.root, SNAPSHOT_FOLDER, chats.group.name) }),
          },
        );
      } catch {
        // Nothing of the failure is told: it could hold a path.
        log('no tools are offered: the workspace could not be opened');
        toolSet = { names: [], forConversation: () => ({ tools: [] }) };
      }
    }
    approvals = request.params.approvals === true;
    adds = request.params.adds === true;
    // Only now is another request taken: the store is open or it is off.
    initialized = true;
    const result: InitializeResult = {
      protocolVersion: PROTOCOL_VERSION,
      core: info,
      savedChats,
      tools: [...toolSet.names],
    };
    void reply(request.id, result);
  };

  const setModel = (request: RequestMessage): void => {
    if (createModel === undefined) {
      void fail(request.id, ErrorCode.MethodNotFound, `unknown method ${request.method}`);
      return;
    }
    // The parameters hold a credential, so they are never logged or echoed.
    if (!isSetModelParams(request.params)) {
      void fail(request.id, ErrorCode.InvalidParams, 'model/set needs a known provider and a key');
      return;
    }
    try {
      const made = createModel(request.params);
      whoIs.set(made, whoFor(request.params));
      const named = whoFor(request.params).name;
      described.set(made, {
        adapter: request.params.provider,
        builder: 1,
        ...(named === undefined ? {} : { model: named }),
      });
      model = made;
    } catch (error) {
      if (error instanceof ModelConfigError) {
        void fail(request.id, ErrorCode.InvalidParams, error.message);
      } else {
        log('building the model failed');
        void fail(request.id, ErrorCode.InternalError, 'the model could not be set up');
      }
      return;
    }
    void reply(request.id, {});
  };

  /**
   * The levels of the model in use, as it was when asked: a model set
   * meanwhile does not change the answer, and the client knows which model
   * it asked about. Without a model there are none.
   */
  const effortLevels = async (request: RequestMessage): Promise<void> => {
    const asked = model;
    const levels =
      asked?.effortLevels === undefined ? [] : await asked.effortLevels().catch(() => undefined);
    const result: EffortLevelsResult = levels === undefined ? {} : { levels };
    await reply(request.id, result);
  };

  /** The list of models that is being asked for, when one is. */
  let listing: AbortController | undefined;
  const listModels = async (request: RequestMessage): Promise<void> => {
    if (options.listModels === undefined) {
      await fail(request.id, ErrorCode.MethodNotFound, `unknown method ${request.method}`);
      return;
    }
    // The parameters hold a credential, so they are never logged or echoed.
    if (!isListModelsParams(request.params)) {
      await fail(
        request.id,
        ErrorCode.InvalidParams,
        'model/list needs a known provider and a key',
      );
      return;
    }
    if (running.has(request.id)) {
      await fail(
        request.id,
        CoreErrorCode.RequestInProgress,
        'a request with this id is still running',
      );
      return;
    }
    // One list at a time: a new one ends the one before it.
    listing?.abort();
    const controller = new AbortController();
    listing = controller;
    // Entered here, the list ends with `$/cancel` and with the connection.
    running.set(request.id, controller);
    if (connection.signal.aborted) {
      controller.abort();
    }
    try {
      await reply(request.id, await options.listModels(request.params, controller.signal));
    } catch (error) {
      if (error instanceof ModelListError) {
        await fail(request.id, CoreErrorCode.ModelsNotListed, error.message);
      } else {
        log('listing the models failed');
        await fail(request.id, ErrorCode.InternalError, 'the models could not be listed');
      }
    } finally {
      running.delete(request.id);
      if (listing === controller) {
        listing = undefined;
      }
    }
  };

  /** A name for a new conversation of this connection. */
  const newConversationId = (): string => {
    let conversationId = createConversationId();
    while (conversations.has(conversationId)) {
      conversationId = createConversationId();
    }
    return conversationId;
  };

  const createConversation = (request: RequestMessage): void => {
    const conversationId = newConversationId();
    conversations.set(conversationId, new Conversation());
    const result: ConversationCreateResult = { conversationId };
    void reply(request.id, result);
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
    // name gets a key no model chosen now has: a note too many does less
    // harm than one missing.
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

  /**
   * What the conversation keeps of a reply. A declined reply keeps nothing. A
   * stopped reply keeps only the text written so far, so that a block the
   * provider had not finished, such as signed thinking, is never sent back.
   * Any other reply keeps the parts the adapter returned, or its text.
   */
  /** The limits each model's provider stated, once it has answered. */
  const limits = new WeakMap<Model, ModelLimits>();
  /** When a model may be asked again: never (`Infinity`), or from a time on. */
  const askAgain = new WeakMap<Model, number>();
  const now = options.now ?? Date.now;
  const elapsed = options.elapsed ?? (() => performance.now());

  /**
   * Asks a model's provider for its limits, without making anything wait for
   * the answer. An answer is final. So is a failure that asking again cannot
   * change, such as an address without this question or a refused key: a
   * changed setting gives a new model, which is asked afresh. After any other
   * failure the question waits before it is asked again.
   */
  const askLimits = (model: Model): void => {
    if (model.limits === undefined || now() < (askAgain.get(model) ?? 0)) {
      return;
    }
    askAgain.set(model, Infinity);
    model.limits().then(
      (stated) => {
        limits.set(model, checkedLimits(stated));
      },
      (error: unknown) => {
        const passing = error instanceof ModelError && PASSING_FAILURES.has(error.kind);
        if (passing) {
          askAgain.set(model, now() + LIMITS_RETRY_MS);
        }
        log(
          `the limits of the model are unknown${passing ? '' : ' and will not be asked again'}: ${describe(error)}`,
        );
      },
    );
  };

  /**
   * Where the conversation stands after a reply that was kept whole and that
   * the provider counted. After a reply another model wrote, the counts and
   * the limit of the model asked for no longer describe the same thing, so
   * nothing is told.
   */
  const contextAfter = (
    stopReason: StopReason,
    counts: TokenUsage | undefined,
    model: Model,
    rerouted: boolean,
  ): ContextSize | undefined => {
    if (counts === undefined || rerouted || (stopReason !== 'end' && stopReason !== 'max_tokens')) {
      return undefined;
    }
    const usedTokens = counts.inputTokens + counts.outputTokens;
    if (!isCount(usedTokens)) {
      return undefined;
    }
    const limitTokens = limits.get(model)?.contextTokens;
    return { usedTokens, ...(limitTokens === undefined ? {} : { limitTokens }) };
  };

  /** Thinking blocks of later steps are numbered after those of earlier ones. */
  const BLOCKS_PER_STEP = 4096;

  /**
   * Runs one turn of a conversation to its single answer. It never rejects.
   *
   * A turn is a loop: the model replies, the tools it asks for are run, and
   * their results go back, until it asks for none. What the conversation
   * keeps of the turn is decided before the answer is sent, so the client
   * can send the next message as soon as it has the answer. A turn in which
   * a tool was asked for and answered is kept whatever came after, since
   * what a tool did cannot be taken back by forgetting it. Any other turn
   * is kept when it ended with text of the model: one that ended, reached
   * the output limit or was stopped by the user keeps the text written so
   * far, and one that failed or was declined is not kept, so the user can
   * send the message again.
   */
  const chat = async (
    request: RequestMessage,
    text: string,
    model: Model,
    conversation: Conversation,
    waitedMs: number,
    effort: Effort | undefined,
  ): Promise<void> => {
    const started = elapsed();
    // Rounded down, like a timer: a time is never told longer than it was.
    const since = (from: number): number => Math.max(0, Math.floor(elapsed() - from));
    // The model's thinking, block by block in the order it started. A block
    // starts once and ends once; a step that does not fit is not passed on.
    const blocks = new Map<number, { summary: string; from: number; elapsedMs?: number }>();
    /** What was measured, with every block that is still open ended now. */
    const timing = (): RequestTiming => {
      const thinking = [...blocks.values()].map((block) => ({
        summary: block.summary,
        elapsedMs: block.elapsedMs ?? since(block.from),
      }));
      return {
        elapsedMs: waitedMs + since(started),
        ...(thinking.length === 0 ? {} : { thinking }),
      };
    };
    const controller = new AbortController();
    running.set(request.id, controller);
    const cancelled = whenAborted(controller.signal);
    const sent = sentOf(conversation);
    sent.begin();
    /** Whether the turn has let go of what was sent into it. */
    let sentEnded = false;
    /** Lets go of it. What went back to the person since is told with their next message. */
    const endSent = (byItself: boolean): void => {
      sent.end(byItself);
      noteTakenBack(conversation);
    };
    const tellAdded = async (message: number, state: AddedState): Promise<void> => {
      const params: ChatAddedParams = { requestId: request.id, message, state };
      await send({ jsonrpc: '2.0', method: CHAT_ADDED_METHOD, params });
    };
    /** The messages the client was told the model has read. */
    const toldRead = new Set<number>();
    const tellRead = (message: number): void => {
      if (!toldRead.has(message)) {
        toldRead.add(message);
        void tellAdded(message, 'read');
      }
    };
    // The project rules: told with the first message, and again only when
    // they changed. Read before the turn begins, and the conversation is
    // held meanwhile, so no other request starts or changes it. They are
    // told with this message alone: kept with it when the turn is kept, and
    // read and told again with the next one when it is not.
    let rules: RulesInUse | undefined;
    const rulesNotes: string[] = [];
    // The rules of folders below the roots: told after the results of the
    // first tool that works in one, and at the start of a turn when they changed.
    let nested: NestedRules | undefined;
    if (toolSet.rules !== undefined) {
      preparing.add(conversation);
      try {
        const read = await toolSet.rules();
        const rulesNote = rulesNoteFor(conversation, read);
        rules = rulesInUse(read, rulesNote);
        nested = toolSet.nested?.(read, conversation);
        rulesNotes.push(
          ...(rulesNote === undefined ? [] : [rulesNote]),
          ...((await nested?.changed()) ?? []),
        );
      } catch (error) {
        // Only the code: the message of a failure of the disk holds a path.
        log(`the project rules could not be read: ${codeOf(error) ?? 'no code'}`);
      } finally {
        preparing.delete(conversation);
      }
    }
    // A model that goes on from replies another model wrote is told so,
    // or it takes them, and what they say it did, as its own.
    const who = whoIs.get(model);
    const before = repliedBy.get(conversation);
    const switched = who !== undefined && before !== undefined && before.key !== who.key;
    const turn = conversation.begin(text, [
      ...rulesNotes,
      ...(switched ? [switchNote(before, who)] : []),
    ]);
    const saving = saverOf(conversation);
    if (saving !== undefined) {
      saving.turn = controller;
    }
    const saver = saving?.saver;
    /** The text the model wrote in its last reply so far, and the reply it belongs to. */
    let written = { step: -1, text: '' };
    /** What the person was shown of each tool request, for the step of its results. */
    const facts = new Map<string, ToolFact>();
    const targets = new Map<string, string>();
    let rerouted = false;
    // Read through a function: it is set from the listener, which the compiler does not follow.
    const wasRerouted = (): boolean => rerouted;
    /** The model that wrote the reply in place of the one asked for, when the provider named it. */
    let stoodIn: string | undefined;
    let leftOut = false;
    /** Whether a turn that failed is part of the conversation all the same. */
    let keptThoughFailed = false;
    // A step that fits no block is left out, and that is said once: it
    // means the adapter broke the rule about blocks.
    const leaveOut = (): void => {
      if (!leftOut) {
        leftOut = true;
        log('a step of the thinking fitted no open block and was left out');
      }
    };
    /** The requests for tools of this turn, numbered in the order they are first told. */
    const calls = new Map<string, number>();
    const callOf = (key: string): number => {
      const known = calls.get(key);
      if (known !== undefined) {
        return known;
      }
      calls.set(key, calls.size);
      return calls.size - 1;
    };
    /** The drawings that the reply under way corrects, for its step. */
    let redrawn: Redrawn[] = [];
    /** The name each request was told by while the model wrote it. */
    const writing = new Map<string, string>();
    /** Passes on what the model writes and thinks, and the steps of its tools. */
    const onEvent = async (told: LoopEvent): Promise<void> => {
      if (told.type === 'tool-output') {
        const params: ChatToolParams = {
          requestId: request.id,
          call: callOf(told.key),
          step: 'output',
          name: isToolName(told.name) ? told.name : 'unknown',
          output: told.output.slice(-MAX_LIVE_OUTPUT_CHARS),
        };
        await Promise.race([send({ jsonrpc: '2.0', method: CHAT_TOOL_METHOD, params }), cancelled]);
        return;
      }
      if (told.type === 'redrawn') {
        const { was, now, from, to } = told;
        redrawn.push({ from, to });
        const params: ChatRedrawnParams = { requestId: request.id, was, now };
        await Promise.race([
          send({ jsonrpc: '2.0', method: CHAT_REDRAWN_METHOD, params }),
          cancelled,
        ]);
        return;
      }
      if (told.type !== 'model') {
        const started = told.type === 'tool-started';
        const asked = started ? told : told.invocation;
        const about = {
          requestId: request.id,
          call: callOf(asked.key),
          // A model can ask for a tool by any text. Only a name is passed on.
          name: isToolName(asked.name) ? asked.name : 'unknown',
        };
        const words = toolWords(started ? told.target : told.summary);
        if (started) {
          if (words !== undefined) {
            targets.set(asked.key, words);
          }
        } else {
          const target = targets.get(asked.key);
          facts.set(asked.key, {
            key: asked.key,
            name: about.name,
            ...(target === undefined ? {} : { target }),
            state: told.invocation.state,
            ...(words === undefined ? {} : { summary: words }),
            ...(told.output === undefined
              ? {}
              : { output: told.output.slice(0, MAX_TOOL_OUTPUT_CHARS) }),
          });
        }
        const params: ChatToolParams = started
          ? { ...about, step: 'start', ...(words === undefined ? {} : { target: words }) }
          : {
              ...about,
              step: 'end',
              state: told.invocation.state,
              ...(words === undefined ? {} : { summary: words }),
              ...(told.output === undefined
                ? {}
                : { output: told.output.slice(0, MAX_TOOL_OUTPUT_CHARS) }),
            };
        await Promise.race([send({ jsonrpc: '2.0', method: CHAT_TOOL_METHOD, params }), cancelled]);
        return;
      }
      const event = told.event;
      // A new reply of the model: what an earlier one wrote is not its text.
      if (told.step !== written.step) {
        written = { step: told.step, text: '' };
      }
      if (event.type === 'text') {
        written = { step: told.step, text: written.text + event.text };
        const params: ChatDeltaParams = { requestId: request.id, text: event.text };
        await Promise.race([
          send({ jsonrpc: '2.0', method: CHAT_DELTA_METHOD, params }),
          cancelled,
        ]);
      } else if (event.type === 'thinking') {
        if (!isCount(event.block) || event.block >= BLOCKS_PER_STEP) {
          leaveOut();
          return;
        }
        // One number for each block of the whole turn, whichever step it is in.
        const number = told.step * BLOCKS_PER_STEP + event.block;
        const block = blocks.get(number);
        const about = { requestId: request.id, block: number };
        let params: ChatThinkingParams | undefined;
        if (event.step === 'start') {
          if (block === undefined) {
            blocks.set(number, { summary: '', from: elapsed() });
            params = { ...about, step: 'start' };
          } else {
            leaveOut();
          }
        } else if (block === undefined || block.elapsedMs !== undefined) {
          leaveOut();
        } else if (event.step === 'text') {
          block.summary += event.text;
          params = { ...about, step: 'text', text: event.text };
        } else {
          block.elapsedMs = since(block.from);
          params = { ...about, step: 'end', elapsedMs: block.elapsedMs };
        }
        if (params !== undefined) {
          await Promise.race([
            send({ jsonrpc: '2.0', method: CHAT_THINKING_METHOD, params }),
            cancelled,
          ]);
        }
      } else if (event.type === 'tool') {
        // A request is told while the model still writes it: that it was
        // begun, then what its input tells so far. Its end is told by the
        // loop, once it is known how the request went.
        let params: ChatToolParams;
        if (event.step === 'end') {
          // Only a request that was written whole waits for its turn to run,
          // and only one that was told before can be told as written.
          const name = writing.get(event.key);
          if (event.state !== 'valid' || name === undefined) {
            return;
          }
          params = {
            requestId: request.id,
            call: callOf(event.key),
            step: 'writing',
            name,
            written: true,
          };
        } else {
          const name = isToolName(event.name) ? event.name : 'unknown';
          writing.set(event.key, name);
          const words = event.step === 'input' ? toolWords(event.target) : undefined;
          const lines = event.step === 'input' && isCount(event.lines) ? event.lines : undefined;
          // Lines of a file whose name is not known could be of any file.
          const tail =
            event.step === 'input' &&
            words !== undefined &&
            lines !== undefined &&
            event.tail !== undefined &&
            event.tail.length <= MAX_WRITING_TAIL_CHARS
              ? event.tail
              : undefined;
          params = {
            requestId: request.id,
            call: callOf(event.key),
            step: 'writing',
            name,
            ...(words === undefined ? {} : { target: words }),
            ...(lines === undefined ? {} : { lines }),
            ...(tail === undefined ? {} : { tail }),
          };
        }
        await Promise.race([send({ jsonrpc: '2.0', method: CHAT_TOOL_METHOD, params }), cancelled]);
      } else {
        // The end of the reply.
        rerouted ||= event.rerouted === true;
        if (event.rerouted === true && event.model !== undefined) {
          stoodIn = event.model;
        }
      }
    };
    /** The replies and results this turn added so far, which hold the answers of the person in it. */
    const steps: ChatMessage[] = [];
    /** The commands of this turn for which the person's messages were read, by the key of their request. */
    const readBefore = new Map<
      string,
      { readonly line: string; readonly words: ReadonlySet<string> }
    >();
    /** Tells a request as started once more: until now words of the person were read, and nothing was done. */
    const startsNow = (asked: ApprovalRequest): void => {
      if (controller.signal.aborted) {
        return;
      }
      const target = targets.get(asked.key);
      const params: ChatToolParams = {
        requestId: request.id,
        call: callOf(asked.key),
        step: 'start',
        name: asked.name,
        ...(target === undefined ? {} : { target }),
      };
      void send({ jsonrpc: '2.0', method: CHAT_TOOL_METHOD, params });
    };
    /**
     * Asks the person about a change, through the client, and waits for
     * the answer. A client that would not ask them about work they asked for
     * has their messages read first, and is asked again. The wait ends as a
     * refusal when the request is stopped, which a connection that fails does
     * to every request. An answer in the person's own words is read before it
     * counts.
     */
    const approve = async (
      asked: ApprovalRequest,
      signal: AbortSignal,
    ): Promise<ApprovalDecision> => {
      // A copy with nothing but what a change holds: what is checked here is
      // what the person is shown, whatever the tool does with its own value.
      let change: ProposedChange | undefined;
      let command: ProposedCommand | undefined;
      /** Whether the model says that the person wants to be asked first. */
      let asksFirst = false;
      try {
        change = wholeChange(asked.ask);
        command = change === undefined ? wholeCommand(asked.ask) : undefined;
        asksFirst = (asked.ask as { askFirst?: unknown }).askFirst === true;
      } catch {
        // A value that breaks while it is read is no change.
      }
      const shown =
        change !== undefined
          ? // The person must be asked when the change cannot be taken
            // back, or the file is one through which a change runs. For any
            // other change the client knows what the person chose.
            { change, mustAsk: !change.undoable || change.guarded }
          : command !== undefined
            ? // A command that cannot be allowed for good always waits for the person.
              { command, mustAsk: command.toAllow === undefined }
            : undefined;
      // What cannot be shown is not approved.
      if (shown === undefined || !isToolName(asked.name)) {
        log('a change could not be shown, and was not made');
        return { accept: false, why: 'the change could not be shown to the person' };
      }
      const askClient = (wanted?: boolean): Promise<ApprovalDecision | 'read'> =>
        new Promise((resolve) => {
          let approval = randomBytes(16).toString('hex');
          while (waiting.has(approval)) {
            approval = randomBytes(16).toString('hex');
          }
          const stop = (): void => {
            if (ends()) {
              resolve({ accept: false });
            }
          };
          /** Once, and the name is gone in the same step. */
          const ends = (): boolean => {
            if (waiting.get(approval) !== done) {
              return false;
            }
            waiting.delete(approval);
            signal.removeEventListener('abort', stop);
            return true;
          };
          const done = (decision: ApprovalDecision | 'read'): void => {
            if (!ends()) {
              return;
            }
            // Which messages came before the answer is only known now. Of
            // an answer without words the person may know nothing.
            const theirs =
              decision !== 'read' &&
              (decision.said !== undefined || (!decision.accept && decision.why === undefined));
            resolve(theirs ? { ...decision, after: sent.last } : decision);
          };
          waiting.set(approval, done);
          signal.addEventListener('abort', stop, { once: true });
          if (signal.aborted) {
            stop();
            return;
          }
          const params: ChatApprovalParams | ChatCommandApprovalParams = {
            requestId: request.id,
            call: callOf(asked.key),
            approval,
            name: asked.name,
            ...shown,
            ...(wanted === undefined ? {} : { wanted }),
          };
          // A write that fails ends the connection, and with it this wait.
          void send({ jsonrpc: '2.0', method: CHAT_APPROVAL_METHOD, params });
        });
      const about: AboutToDo =
        command === undefined
          ? {
              file: change?.path ?? '',
              change: change?.kind === 'create' ? 'new' : 'edited',
              removed: change?.removed ?? [],
              added: change?.added ?? [],
            }
          : {
              command: command.command,
              folder: command.root,
              background: command.background === true,
            };
      // A command the model has them asked about is one they did not ask for as it stands.
      const first = await askClient(asksFirst ? false : undefined);
      let decision: ApprovalDecision = first === 'read' ? { accept: false } : first;
      if (first === 'read' && !asksFirst) {
        const line = command?.command.trim();
        const whole = [...turn.whole, ...steps];
        const words = personsWords(whole, sent.kept);
        // They asked for it once, and it is done: a second time, such as
        // to publish again, is for them to say, by what they wrote since.
        // One that failed is tried again.
        const done = [...readBefore].findLast(
          ([key, before]) => before.line === line && facts.get(key)?.state === 'succeeded',
        );
        const meaningOf = (written: readonly Written[]) => {
          const since = written.filter(({ at }) => done?.[1].words.has(at) !== true);
          return since.length === 0
            ? 'other'
            : readRequest(
                model,
                since.map(({ message }) => message),
                about,
                signal,
                { log },
              );
        };
        if (line !== undefined) {
          readBefore.set(asked.key, { line, words: new Set(words.map(({ at }) => at)) });
        }
        let meant = await meaningOf(words);
        // A message kept for later asks for nothing yet, but it can forbid:
        // with its words back in their place, it must still be a yes.
        const all = personsWords(whole, sent.kept, { taken: sent.taken });
        if (meant === 'yes' && all.length > words.length) {
          meant = await meaningOf(all);
        }
        // They wrote something meanwhile: the model hears that before anything is asked.
        if (command !== undefined && sent.waiting) {
          return { accept: false, held: true };
        }
        const second = await askClient(meant === 'yes');
        decision = second === 'read' ? { accept: false } : second;
        if (decision.accept) {
          startsNow(asked);
        }
      }
      if (decision.accept || (decision.said ?? '').trim() === '') {
        return decision;
      }
      // The person answered with a message: the model of this turn reads
      // whether they agree to exactly what they saw.
      const { said = '', after } = decision;
      const when = after === undefined ? {} : { after };
      // Kept at once, for a stop while it is read. Not a bare yes: the stop
      // took that back, and later it could pass for a yes to something else.
      if (!isPlainYes(said)) {
        asked.heard?.(said, after);
      }
      const question = command?.question;
      const meant = await readAnswer(
        model,
        {
          ...(question === undefined ? {} : { question }),
          ...about,
          said,
        },
        signal,
        { log },
      );
      // Where nothing could read it, a plain yes counts by itself: to a
      // question, to a change, which is shown whole and asks nothing else, or
      // to files put back, which the words above them say.
      const byItself =
        meant === 'unread' &&
        (question !== undefined || change !== undefined || command?.restores !== undefined) &&
        isPlainYes(said);
      if (meant !== 'yes' && !byItself) {
        return { accept: false, said, meant, ...when };
      }
      startsNow(asked);
      return { accept: true, said, ...when };
    };
    /**
     * Asks the client which of these drawings it could not draw. One that
     * does not answer in time says nothing, and the turn ends as it is.
     */
    const checkDrawings = (
      drawings: readonly Drawing[],
      signal: AbortSignal,
    ): Promise<readonly DrawingProblem[]> =>
      new Promise((resolve) => {
        const check = randomUUID();
        const done = (problems: readonly DrawingProblem[]): void => {
          drawingChecks.delete(check);
          clearTimeout(timer);
          signal.removeEventListener('abort', none);
          resolve(problems);
        };
        const none = (): void => {
          done([]);
        };
        const timer = setTimeout(() => {
          log('the client did not say in time whether the drawings of a reply came out');
          none();
        }, options.drawingsWaitMs ?? DRAWINGS_WAIT_MS);
        signal.addEventListener('abort', none, { once: true });
        drawingChecks.set(check, done);
        const params: ChatDrawingsParams = { requestId: request.id, check, drawings };
        void send({ jsonrpc: '2.0', method: CHAT_DRAWINGS_METHOD, params });
      });
    askLimits(model);
    let changes: ConversationTools['changes'];
    /**
     * What the turn changed in the files, for its answer. The turn is over
     * for the files from here on: what it changed is worked out now.
     */
    const changedBy = async (): Promise<{ changes?: ChangedByTurn }> => {
      if (changes === undefined) {
        return {};
      }
      try {
        changes.end(turnKey(request.id));
        // The answer is not held up for long by this, and never for good:
        // a turn that was stopped must end.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<undefined>((resolve) => {
          timer = setTimeout(
            () => {
              resolve(undefined);
            },
            options.changesWaitMs ??
              (controller.signal.aborted ? CHANGES_WAIT_MS.stopped : CHANGES_WAIT_MS.ended),
          );
        });
        const kept = await Promise.race([changes.files(turnKey(request.id)), late]);
        clearTimeout(timer);
        if (kept === undefined) {
          log('what a turn changed was not known in time for its answer');
          return {};
        }
        return kept.length === 0
          ? {}
          : {
              changes: {
                files: kept.length,
                // One a client cannot read, such as a name with a line break, is counted only.
                named: kept
                  .filter(({ path }) => isPathFromFolder(path))
                  .slice(0, MAX_NAMED_FILES)
                  .map(({ folder, path }) => ({ root: folder, path })),
              },
            };
      } catch {
        return {};
      }
    };
    /** What every answer to the turn tells at its end: what it changed, and the chat it is saved in. */
    const told = async (): Promise<{
      changes?: ChangedByTurn;
      chatId?: string;
      notSaved?: NotSavedReason;
      rules?: RulesInUse;
    }> => {
      const changed = await changedBy();
      const chatId = saver?.chat;
      // The rules of folders below the roots the model holds now, told
      // before this turn or in it.
      const inFolders = nested?.files() ?? [];
      const given: RulesInUse | undefined =
        inFolders.length === 0 ? rules : { ...(rules ?? { files: [] }), nested: inFolders };
      const notSaved: NotSavedReason | undefined =
        saver === undefined ? chatsOff : saver.state === 'taken' ? 'taken' : saver.stopped;
      return {
        ...changed,
        ...(chatId === undefined ? {} : { chatId }),
        ...(notSaved === undefined ? {} : { notSaved }),
        ...(given === undefined ? {} : { rules: given }),
      };
    };
    try {
      let own = toolsOf.get(conversation);
      if (own === undefined) {
        own = toolSet.forConversation();
        toolsOf.set(conversation, own);
      }
      changes = own.changes;
      // The turn is known by the id of its request, which the client has.
      changes?.begin(turnKey(request.id), text);
      // Saved before the model is asked: a turn never acts unrecorded.
      await saver?.begin({
        user: text,
        request: described.get(model) ?? { adapter: 'given', builder: 1 },
        ...(turn.told.notes.length === 0 ? {} : { notes: turn.told.notes }),
        ...(turn.told.pending === 0 ? {} : { pending: turn.told.pending }),
        ...(turn.told.joins ? { joins: true as const } : {}),
      });
      if (saver?.state === 'taken') {
        // What the conversation holds is not what the chat holds now, so the
        // model is not asked. The client opens the chat again.
        for (const [id, held] of conversations) {
          if (held === conversation) {
            conversations.delete(id);
          }
        }
        const stopped = (await own.end?.()) === true;
        await send({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: CoreErrorCode.ChatWentOn,
            message: 'the chat went on in another window',
            ...(stopped ? { data: { stopped } } : {}),
          },
        });
        return;
      }
      // The client knows the chat from here on, while the reply is written.
      const savedIn = saver?.chat;
      if (savedIn !== undefined && saver?.state === 'saving') {
        const params: ChatSavedParams = { requestId: request.id, chatId: savedIn };
        await send({ jsonrpc: '2.0', method: CHAT_SAVED_METHOD, params });
      }
      const outcome = await runTurn({
        model,
        tools:
          adds && own.tools.length > 0
            ? [...own.tools, doNextTool(sent, (number, state) => void tellAdded(number, state))]
            : own.tools,
        sent: {
          get waiting() {
            return sent.waiting;
          },
          read: () => sent.read(),
          given: (messages) => {
            for (const { number } of messages) {
              tellRead(number);
            }
          },
        },
        ...(toolSet.system === undefined ? {} : { system: toolSet.system }),
        messages: turn.messages,
        signal: controller.signal,
        memory: conversation.memory,
        unsettled: conversation.unsettled,
        ...(effort === undefined ? {} : { effort }),
        // The provider may say it while the turn runs, as in the first turn of a model.
        get contextTokens() {
          return limits.get(model)?.contextTokens;
        },
        size: conversation.size,
        shorten: async (note, added) => {
          const made = turn.shorten(added, (gone, sent) => leadFor(gone, note, sent));
          if (made !== undefined) {
            await saver?.shortened(made.lead);
          }
          return made?.messages;
        },
        ...(options.bounds === undefined ? {} : { bounds: options.bounds }),
        onEvent,
        notesAfter: async (requests, results) => {
          // The rules of folders are left out when they cannot be read, and nothing else is.
          const rulesOfFolders = await Promise.resolve(nested?.after(requests, results)).catch(
            () => undefined,
          );
          return [...(rulesOfFolders ?? []), ...sent.takenBack().map(takenBackNote)];
        },
        // Without a client that asks the person, nothing that needs them is done.
        ...(approvals ? { approve } : {}),
        ...(drawingKinds.length === 0
          ? {}
          : { drawings: { kinds: drawingKinds, check: checkDrawings } }),
        onMessage: (message: ChatMessage) => {
          steps.push(message);
          const corrected = message.role === 'assistant' ? redrawn : [];
          if (message.role === 'assistant') {
            redrawn = [];
          }
          if (saver === undefined) {
            return undefined;
          }
          const results = message.parts.flatMap((part) =>
            part.kind === 'tool-result' ? [part.result.requestKey] : [],
          );
          const tools = results.flatMap((key) => {
            const fact = facts.get(key);
            return fact === undefined ? [] : [fact];
          });
          // A reply is saved with its own thinking: the blocks of its step.
          const thought =
            message.role === 'assistant'
              ? [...blocks.entries()]
                  .filter(([number]) => Math.floor(number / BLOCKS_PER_STEP) === written.step)
                  .map(([, block]) => ({
                    summary: block.summary,
                    elapsedMs: block.elapsedMs ?? since(block.from),
                  }))
              : [];
          return saver.step(
            message,
            {
              ...(tools.length === 0 ? {} : { tools }),
              ...(thought.length === 0 ? {} : { thinking: thought }),
              ...(corrected.length === 0 ? {} : { redrawn: corrected }),
            },
            conversation.memory,
          );
        },
        ...(saver === undefined ? {} : { beforeChange: () => saver.held() }),
      });
      const acted = outcome.invocations.length > 0;
      const end = outcome.end;
      // Decided before anything is answered.
      const kept = turn.endWith(outcome.messages, acted);
      if (kept) {
        conversation.size = outcome.size;
        // One that went into the conversation just before a stop or a failure
        // stays in it, though no answer began. A client that was not told
        // would send it again.
        for (const part of outcome.messages.flatMap(({ parts }) => parts)) {
          if (part.kind === 'text' && part.sent !== undefined) {
            tellRead(part.sent);
          }
        }
      }
      // Checked again here: a model is not always one of this code base's adapters.
      const counts: TokenUsage | undefined =
        outcome.usage === undefined ? undefined : checkedUsage(outcome.usage);
      // A turn the conversation did not keep, such as a reply without text,
      // adds nothing to it, so its counts say nothing about its size.
      const context =
        kept && end.kind === 'reply' && !controller.signal.aborted
          ? contextAfter(end.reason, counts, model, wasRerouted())
          : undefined;
      if (saver !== undefined) {
        const count = kept ? outcome.messages.length : 0;
        const stoppedHere = controller.signal.aborted || end.kind === 'stopped';
        // The thinking went with the steps; the end keeps the time of the turn.
        const { elapsedMs } = timing();
        // Who wrote the reply, so that a switch of model is noticed after reopening.
        const answered = stoodIn ?? who?.name;
        // The text is that of the turn's last reply, also one that was declined or failed.
        const last: EndOfTurn =
          end.kind === 'failed' && !stoppedHere
            ? {
                outcome: 'failed',
                kind: end.error instanceof ModelError ? end.error.kind : INTERNAL_FAILURE,
                text: written.text,
                kept: count,
                elapsedMs,
              }
            : {
                outcome: 'reply',
                stopReason: stoppedHere
                  ? 'cancelled'
                  : end.kind === 'bound'
                    ? 'limit'
                    : end.kind === 'reply'
                      ? end.reason
                      : 'cancelled',
                text: written.text,
                kept: count,
                elapsedMs,
                ...(answered === undefined ? {} : { model: answered }),
                ...(wasRerouted() ? { rerouted: true as const } : {}),
                ...(context === undefined || stoppedHere ? {} : { context }),
              };
        await saver.finish(last);
      }
      if (kept && outcome.note !== undefined) {
        tellNext(conversation, outcome.note);
      }
      // A reply another model took over was, at its end, written by that model.
      const wrote = stoodIn === undefined ? who : { key: stoodIn, name: stoodIn };
      if (kept && wrote !== undefined) {
        repliedBy.set(conversation, wrote);
      }
      // In the step in which the answer is made up: what comes from here on is for the next turn.
      sentEnded = true;
      endSent(!controller.signal.aborted && end.kind === 'reply' && end.reason === 'end');
      if (end.kind === 'failed' && !controller.signal.aborted) {
        keptThoughFailed = kept;
        throw end.error;
      }
      const stopReason: StopReason =
        controller.signal.aborted || end.kind === 'stopped' || end.kind === 'failed'
          ? 'cancelled'
          : end.kind === 'bound'
            ? 'limit'
            : end.reason;
      let result: ChatSendResult = {
        stopReason,
        ...(stopReason === 'limit' && end.kind === 'bound' ? { limit: end.bound } : {}),
        ...timing(),
        ...(counts === undefined ? {} : { usage: counts }),
        ...(await told()),
      };
      if (context !== undefined && stopReason !== 'cancelled') {
        result = { ...result, context };
      }
      await reply(request.id, result);
    } catch (error) {
      if (controller.signal.aborted) {
        const result: ChatSendResult = {
          stopReason: 'cancelled',
          ...timing(),
          ...(await told()),
        };
        await reply(request.id, result);
      } else if (error instanceof ModelError) {
        // The provider's own wording is in the log. The client gets the
        // kind, and one line of that wording where only it says what to change.
        log(`model request failed (${error.kind}): ${error.message}`);
        const reason = shownReason(error.kind, error.said);
        const data: ModelRequestFailedData = {
          kind: error.kind,
          ...(reason === undefined ? {} : { reason }),
          ...timing(),
          ...(await told()),
          ...(keptThoughFailed ? { kept: true as const } : {}),
        };
        await send({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: CoreErrorCode.ModelRequestFailed,
            message: 'the model request failed',
            data,
          },
        });
      } else {
        log(`chat request failed: ${describe(error)}`);
        // The time and the thinking are told with this failure too.
        const data: TurnFailedData = {
          ...timing(),
          ...(await told()),
          ...(keptThoughFailed ? { kept: true as const } : {}),
        };
        await send({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: ErrorCode.InternalError, message: 'the model request failed', data },
        });
      }
    } finally {
      // Has no effect when the turn has ended, even if the next one has begun.
      turn.end();
      changes?.end(turnKey(request.id));
      running.delete(request.id);
      // For a turn that broke off before its end was known. The next one may have begun otherwise.
      if (!sentEnded) {
        endSent(false);
      }
    }
  };

  /**
   * Lets go of a conversation the client no longer needs: its messages, and
   * what its tools keep, go with it. Its saved chat stays, and opens again
   * as a new conversation. Refused while anything still works in it.
   */
  const close = async (request: RequestMessage): Promise<void> => {
    if (!isChatCloseParams(request.params)) {
      await fail(request.id, ErrorCode.InvalidParams, 'chat/close needs a conversation');
      return;
    }
    const { conversationId } = request.params;
    const conversation = conversations.get(conversationId);
    const working = (): boolean =>
      conversation !== undefined &&
      (conversation.busy ||
        preparing.has(conversation) ||
        deleting.has(conversation) ||
        conversation.unsettled.size > 0);
    if (working()) {
      await fail(request.id, CoreErrorCode.ConversationBusy, 'the conversation is still working');
      return;
    }
    // What is still being saved is saved before the chat can be opened again.
    if (conversation !== undefined) {
      await savers.get(conversation)?.saver.settled();
    }
    if (working()) {
      await fail(request.id, CoreErrorCode.ConversationBusy, 'the conversation is still working');
      return;
    }
    if (conversations.get(conversationId) === conversation) {
      conversations.delete(conversationId);
    }
    if (conversation !== undefined) {
      await toolsOf.get(conversation)?.end?.();
    }
    await reply(request.id, {});
  };

  /**
   * What the files of a turn, or the one asked for, held before it and when
   * it had ended. Undefined when the request was refused. What is kept of a
   * turn that ended stays as it is, so another turn may run meanwhile.
   */
  const sidesFor = async (
    request: RequestMessage,
    { conversationId, requestId }: ChatTurnParams,
    only?: FileName,
  ): Promise<TurnSides | undefined> => {
    const conversation = conversations.get(conversationId);
    if (conversation === undefined) {
      await fail(request.id, CoreErrorCode.UnknownConversation, 'there is no such conversation');
      return undefined;
    }
    const kept = await toolsOf.get(conversation)?.changes?.sides?.(turnKey(requestId), only);
    if (kept === undefined || (only === undefined && kept.files.length === 0)) {
      await fail(request.id, CoreErrorCode.NothingKept, 'no changes of this turn are kept');
      return undefined;
    }
    return kept;
  };

  /** Answers which files a turn changed, and by how many lines. */
  const turnReview = async (request: RequestMessage): Promise<void> => {
    if (!isChatTurnParams(request.params)) {
      await fail(
        request.id,
        ErrorCode.InvalidParams,
        'chat/turnReview needs a conversation and a turn',
      );
      return;
    }
    const kept = await sidesFor(request, request.params);
    if (kept === undefined) {
      return;
    }
    const files: ReviewFile[] = [];
    let { more } = kept;
    for (const sides of kept.files) {
      const { folder, path } = sides;
      // One a client cannot read, such as a name with a line break, is counted only.
      if (!isPathFromFolder(path)) {
        more += 1;
        continue;
      }
      const lines = countOf(sides);
      files.push({
        root: folder,
        path,
        change: changeOf(sides),
        ...(lines === undefined ? {} : { lines }),
        before: beforeOf(sides),
        now: await nowAt(folder, path),
      });
      // Other requests are answered between two files.
      await otherWork();
    }
    const result: ChatTurnReviewResult = { files, more };
    await reply(request.id, result);
  };

  /** The one file of a turn a request asks for. Undefined when the request was refused. */
  const fileFor = async (request: RequestMessage): Promise<KeptSides | undefined> => {
    if (!isChatTurnFileParams(request.params)) {
      await fail(
        request.id,
        ErrorCode.InvalidParams,
        `${request.method} needs a conversation, a turn and a file`,
      );
      return undefined;
    }
    const { root: folder, path } = request.params;
    const kept = await sidesFor(request, request.params, { folder, path });
    if (kept === undefined) {
      return undefined;
    }
    const [file] = kept.files;
    if (file === undefined) {
      await fail(request.id, CoreErrorCode.FileNotKept, NOT_OF_TURN);
    }
    return file;
  };

  /** Answers what one file of a turn held before it. */
  const turnFile = async (request: RequestMessage): Promise<void> => {
    const before = (await fileFor(request))?.before;
    if (before === undefined) {
      return;
    }
    if (before.state !== 'file') {
      const why = before.state === 'absent' ? NOT_THERE_BEFORE : before.why;
      await fail(request.id, CoreErrorCode.FileNotKept, why);
      return;
    }
    const result: ChatTurnFileResult = { content: Buffer.from(before.bytes).toString('base64') };
    await reply(request.id, result);
  };

  /** Answers which lines a turn changed in one of its files. */
  const turnLines = async (request: RequestMessage): Promise<void> => {
    const file = await fileFor(request);
    if (file === undefined) {
      return;
    }
    const lines = changedLinesOf(file);
    if ('why' in lines) {
      await fail(request.id, CoreErrorCode.FileNotKept, lines.why);
      return;
    }
    await reply(request.id, lines);
  };

  /** Runs a request that only looks at the changes of a turn. */
  const showing = async (
    request: RequestMessage,
    show: (request: RequestMessage) => Promise<void>,
  ): Promise<void> => {
    try {
      await show(request);
    } catch {
      // Nothing of the failure is told: it could hold a path.
      log('the changes of a turn could not be looked at');
      await fail(
        request.id,
        ErrorCode.InternalError,
        'the changes of the turn could not be looked at',
      );
    }
  };

  /** Takes what the person decided about a change that waits. */
  const answerApproval = (request: RequestMessage): void => {
    if (!isChatApproveParams(request.params)) {
      void fail(
        request.id,
        ErrorCode.InvalidParams,
        'chat/approve needs an approval and a decision',
      );
      return;
    }
    const done = waiting.get(request.params.approval);
    if (done === undefined) {
      void fail(request.id, CoreErrorCode.UnknownApproval, 'no change waits under this approval');
      return;
    }
    const { decision, said, unsaved = [] } = request.params;
    done(
      decision === 'read'
        ? 'read'
        : decision === 'accept'
          ? { accept: true }
          : decision === 'unsaved'
            ? {
                accept: false,
                why: `${
                  oneLine(unsaved.map(({ path }) => path).join(', '), MAX_CHANGE_PATH) ?? 'a file'
                } ${unsaved.length > 1 ? 'are' : 'is'} open in the editor with changes that are not saved, and the person must save or discard them first`,
              }
            : // What the person wrote goes on with it. About a command, it is read first.
              { accept: false, ...(said === undefined ? {} : { said }) },
    );
    void reply(request.id, {});
  };

  /** Takes what the client says of the drawings of a reply. An answer that comes late changes nothing. */
  const takeDrawn = (request: RequestMessage): void => {
    if (!isChatDrawnParams(request.params)) {
      void fail(request.id, ErrorCode.InvalidParams, 'chat/drawn needs a check and its problems');
      return;
    }
    drawingChecks.get(request.params.check)?.(request.params.problems);
    void reply(request.id, {});
  };

  /** Takes a message into a conversation that is working. */
  const addMessage = (request: RequestMessage): void => {
    if (!isChatAddParams(request.params)) {
      void fail(request.id, ErrorCode.InvalidParams, 'chat/add needs a conversation and a text');
      return;
    }
    const conversation = conversations.get(request.params.conversationId);
    if (conversation === undefined) {
      void fail(request.id, CoreErrorCode.UnknownConversation, 'there is no such conversation');
      return;
    }
    const message = sentOf(conversation).add(request.params.text);
    if (message === undefined) {
      void fail(request.id, CoreErrorCode.NotWorking, 'no reply is being written');
      return;
    }
    const result: ChatAddResult = { message };
    void reply(request.id, result);
  };

  /** Takes out a message that was not read, or that is kept as next. */
  const takeMessage = (request: RequestMessage): void => {
    if (!isChatTakeParams(request.params)) {
      void fail(
        request.id,
        ErrorCode.InvalidParams,
        'chat/take needs a conversation and a message',
      );
      return;
    }
    const conversation = conversations.get(request.params.conversationId);
    if (conversation === undefined) {
      void fail(request.id, CoreErrorCode.UnknownConversation, 'there is no such conversation');
      return;
    }
    const sent = sentOf(conversation);
    const { message, starts } = request.params;
    const result: ChatTakeResult = { taken: sent.take(message, starts) };
    // A running turn tells the model itself, with its next step.
    if (!sent.open) {
      noteTakenBack(conversation);
    }
    void reply(request.id, result);
  };

  const handleRequest = (request: RequestMessage): void => {
    if (request.method === INITIALIZE_METHOD) {
      const task = initialize(request)
        .catch((error: unknown) => {
          closeConnection(error);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
      return;
    }
    if (!initialized) {
      void fail(request.id, CoreErrorCode.NotInitialized, 'the first request must be initialize');
      return;
    }
    if (request.method === SET_MODEL_METHOD) {
      setModel(request);
      return;
    }
    if (request.method === EFFORT_LEVELS_METHOD) {
      const task: Promise<void> = effortLevels(request)
        .catch((error: unknown) => {
          closeConnection(error);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
      return;
    }
    if (request.method === LIST_MODELS_METHOD) {
      // Kept among the work the end waits for, a bounded time.
      const task: Promise<void> = listModels(request)
        .catch((error: unknown) => {
          closeConnection(error);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
      return;
    }
    if (request.method === CONVERSATION_CREATE_METHOD) {
      createConversation(request);
      return;
    }
    const savedChatsWork =
      request.method === CHATS_LIST_METHOD
        ? listChats
        : request.method === CHATS_OPEN_METHOD
          ? openChat
          : request.method === CHATS_DELETE_METHOD
            ? deleteChat
            : undefined;
    if (savedChatsWork !== undefined) {
      const task: Promise<void> = savedChatsWork(request)
        .catch((error: unknown) => {
          closeConnection(error);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
      return;
    }
    if (request.method === CHAT_APPROVE_METHOD) {
      answerApproval(request);
      return;
    }
    if (request.method === CHAT_DRAWN_METHOD) {
      takeDrawn(request);
      return;
    }
    if (request.method === CHAT_ADD_METHOD) {
      addMessage(request);
      return;
    }
    if (request.method === CHAT_TAKE_METHOD) {
      takeMessage(request);
      return;
    }
    if (request.method === CHAT_CLOSE_METHOD) {
      const task = close(request)
        .catch((error: unknown) => {
          closeConnection(error);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
      return;
    }
    const show = {
      [CHAT_TURN_REVIEW_METHOD]: turnReview,
      [CHAT_TURN_FILE_METHOD]: turnFile,
      [CHAT_TURN_LINES_METHOD]: turnLines,
    }[request.method];
    if (show !== undefined) {
      const task = showing(request, show)
        .catch((error: unknown) => {
          closeConnection(error);
        })
        .finally(() => tasks.delete(task));
      tasks.add(task);
      return;
    }
    if (request.method !== CHAT_SEND_METHOD) {
      void fail(request.id, ErrorCode.MethodNotFound, `unknown method ${request.method}`);
      return;
    }
    if (!isChatSendParams(request.params)) {
      void fail(request.id, ErrorCode.InvalidParams, 'chat/send needs a conversation and a text');
      return;
    }
    if (running.has(request.id)) {
      void fail(
        request.id,
        CoreErrorCode.RequestInProgress,
        'a request with this id is still running',
      );
      return;
    }
    if (model === undefined) {
      void fail(request.id, CoreErrorCode.ModelNotSet, 'no model has been chosen yet');
      return;
    }
    const conversation = conversations.get(request.params.conversationId);
    if (conversation === undefined) {
      void fail(request.id, CoreErrorCode.UnknownConversation, 'there is no such conversation');
      return;
    }
    if (conversation.busy || preparing.has(conversation) || deleting.has(conversation)) {
      void fail(
        request.id,
        CoreErrorCode.ConversationBusy,
        'the last reply in this conversation has not ended',
      );
      return;
    }
    // A request keeps the model it started with, even if another is chosen meanwhile.
    const task = chat(
      request,
      request.params.text,
      model,
      conversation,
      readWaitedMs(request.params),
      readEffort(request.params),
    )
      .catch((error: unknown) => {
        closeConnection(error);
      })
      .finally(() => tasks.delete(task));
    tasks.add(task);
  };

  const handleNotification = (notification: NotificationMessage): void => {
    if (notification.method === CANCEL_METHOD && isCancelParams(notification.params)) {
      running.get(notification.params.id)?.abort();
    }
  };

  const handleLine = (line: string): void => {
    let message: Message;
    try {
      message = parseMessage(line);
    } catch (error) {
      if (error instanceof ProtocolError) {
        void fail(null, error.code, error.message);
        return;
      }
      throw error;
    }
    if (isRequest(message)) {
      handleRequest(message);
    } else if (isNotification(message)) {
      handleNotification(message);
    } else {
      log('ignored a response, the core sends no requests');
    }
  };

  try {
    const chunks = input[Symbol.asyncIterator]();
    for (;;) {
      const next = chunks.next();
      next.catch(() => undefined);
      const step = await Promise.race([next, connectionClosed]);
      if (step === 'aborted' || step.done === true) {
        break;
      }
      for (const item of decoder.push(step.value)) {
        if (item.ok) {
          handleLine(item.line);
        } else {
          void fail(null, item.error.code, item.error.message);
        }
      }
    }
  } catch (error) {
    closeConnection(error);
  } finally {
    // The client has stopped sending: stop the model requests, then give
    // their final answers a bounded time to be written.
    for (const controller of running.values()) {
      controller.abort();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, shutdownTimeoutMs);
    });
    // Nothing a tool started runs on after the engine: ended at once,
    // beside the turns that end, so that it never waits for them.
    const toolsClosed = toolSet.close?.();
    const settled = (async () => {
      // Also what is added while this waits.
      while (tasks.size > 0) {
        await Promise.all(tasks);
      }
      await lastWrite;
    })();
    // On a connection that failed nothing can be answered, so the requests
    // are not waited for. What is being saved is waited for in every case,
    // within the same time.
    await Promise.race([settled, timedOut, connectionClosed]);
    await Promise.race([toolsClosed, timedOut]);
    const saved = [...conversations.values()].flatMap(
      (held) => savers.get(held)?.saver.settled() ?? [],
    );
    await Promise.race([Promise.all(saved), timedOut]);
    clearTimeout(timer);
    closeConnection();
  }
  if (failure !== undefined) {
    throw failure.error instanceof Error ? failure.error : new Error(describe(failure.error));
  }
}
