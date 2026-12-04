import {
  CANCEL_METHOD,
  CHAT_DELTA_METHOD,
  CHAT_THINKING_METHOD,
  CHAT_SEND_METHOD,
  CONVERSATION_CREATE_METHOD,
  type ChatDeltaParams,
  type ChatSendResult,
  type ChatThinkingParams,
  type ContextSize,
  type ConversationCreateResult,
  CoreErrorCode,
  ErrorCode,
  INITIALIZE_METHOD,
  type InitializeResult,
  LineDecoder,
  type Message,
  type ModelRequestFailedData,
  type NotificationMessage,
  PROTOCOL_VERSION,
  type PeerInfo,
  ProtocolError,
  type RequestId,
  type RequestMessage,
  type RequestTiming,
  SET_MODEL_METHOD,
  type SavedChats,
  type SetModelParams,
  type StopReason,
  type StorageConfig,
  type TokenUsage,
  encodeMessage,
  isCancelParams,
  isChatSendParams,
  readWaitedMs,
  isInitializeParams,
  isNotification,
  isRequest,
  isSetModelParams,
  isSupportedVersion,
  parseMessage,
} from '@icode/protocol';
import { randomUUID } from 'node:crypto';
import { Conversation } from './conversation.js';
import {
  type MessagePart,
  type Model,
  ModelConfigError,
  ModelError,
  type ModelLimits,
  type ModelUsage,
  checkedLimits,
  checkedUsage,
  isCount,
} from './model.js';
import { StorageRefused } from './storage.js';
import type { Store } from './store.js';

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
   * Opens the store of saved chats in the storage the client gives with
   * `initialize`. Without it nothing is saved. It rejects with a
   * `StorageRefused` when the storage cannot be used.
   */
  readonly openStore?: (storage: StorageConfig) => Promise<Store>;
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

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The code of a failure, as the file system gives one, when it is text. */
function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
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
  const { input, write, info, createModel, openStore } = options;
  let model = options.model;
  const log = options.log ?? (() => undefined);
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5000;
  const decoder = new LineDecoder();
  const createConversationId = options.createConversationId ?? randomUUID;
  const running = new Map<RequestId, AbortController>();
  /** The conversations of this client. They live as long as the connection. */
  const conversations = new Map<string, Conversation>();
  const tasks = new Set<Promise<void>>();
  /**
   * Work on the store that needs no client: opening it, and the cleanup at
   * the start. The end waits for it also when the connection has failed.
   */
  const maintenance = new Set<Promise<void>>();
  /** Set when the client has stopped sending or the connection has failed. */
  let ending = false;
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
   * Removes what earlier runs left behind: generations below the present
   * one, and what deleted chats no longer need. It never rejects, and what
   * it could not remove is tried again at the next start.
   */
  const cleanUp = async (store: Store): Promise<void> => {
    try {
      const left = await store.sweep();
      const { failed } = await store.clean();
      if (left.length > 0 || failed.length > 0) {
        log(
          `the cleanup at the start left ${String(left.length)} older generations and ${String(failed.length)} files of deleted chats`,
        );
      }
    } catch (error) {
      // Only the code: the message of a failure of the disk holds a path.
      log(`the cleanup at the start failed: ${codeOf(error) ?? 'no code'}`);
    }
  };

  /**
   * Opens the store in the storage the client gave, when it gave one and
   * this core can save. A storage that cannot be used turns saving off and
   * fails nothing: its reason is told, and never a path.
   */
  const openSavedChats = async (storage: StorageConfig | undefined): Promise<SavedChats> => {
    if (storage === undefined || openStore === undefined) {
      return { state: 'off', why: 'not-configured' };
    }
    let store: Store;
    try {
      // Taken once: what was checked as text is what is passed on.
      const opening = openStore({ root: storage.root, workspace: storage.workspace });
      // Opening works on the disk, so the end waits for it like for any
      // other work on the store, also when the connection has failed.
      const held: Promise<void> = opening
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => maintenance.delete(held));
      maintenance.add(held);
      store = await opening;
    } catch (error) {
      const refused = error instanceof StorageRefused ? error : undefined;
      const reason = refused?.why ?? 'failed';
      const code = refused?.code;
      log(`saved chats are off: ${reason}${code === undefined ? '' : ` (${code})`}`);
      return { state: 'off', why: 'refused', reason, ...(code === undefined ? {} : { code }) };
    }
    // No cleanup is started once the connection is ending: it would run
    // on after the end, unseen. What it would remove waits for the next start.
    if (!ending) {
      const work = cleanUp(store).finally(() => maintenance.delete(work));
      maintenance.add(work);
    }
    return { state: 'on' };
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
    // Only now is another request taken: the store is open or it is off.
    initialized = true;
    const result: InitializeResult = { protocolVersion: PROTOCOL_VERSION, core: info, savedChats };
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
      model = createModel(request.params);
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

  const createConversation = (request: RequestMessage): void => {
    let conversationId = createConversationId();
    while (conversations.has(conversationId)) {
      conversationId = createConversationId();
    }
    conversations.set(conversationId, new Conversation());
    const result: ConversationCreateResult = { conversationId };
    void reply(request.id, result);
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

  const keptReply = (
    stopReason: StopReason,
    written: string,
    parts: readonly MessagePart[] | undefined,
  ): readonly MessagePart[] | undefined => {
    if (stopReason === 'refusal') {
      return undefined;
    }
    if (stopReason === 'cancelled' || parts === undefined) {
      return [{ kind: 'text', text: written }];
    }
    return parts;
  };

  /**
   * Runs one turn of a conversation to its single answer. It never rejects.
   *
   * What the conversation keeps of the turn is decided before the answer is
   * sent, so the client can send the next message as soon as it has the
   * answer. A turn that ended, reached the output limit or was stopped by the
   * user is kept with the text written so far. A turn that failed or was
   * declined is not kept: the user can send the message again, and a declined
   * request does not stay in what later requests carry.
   */
  const chat = async (
    request: RequestMessage,
    text: string,
    model: Model,
    conversation: Conversation,
    waitedMs: number,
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
    const turn = conversation.begin(text);
    let written = '';
    let stopReason: StopReason | undefined;
    let parts: readonly MessagePart[] | undefined;
    let usage: ModelUsage | undefined;
    let rerouted = false;
    let leftOut = false;
    askLimits(model);
    try {
      const stream = model.stream({
        messages: turn.messages,
        signal: controller.signal,
        memory: conversation.memory,
      });
      const events = stream[Symbol.asyncIterator]();
      try {
        while (stopReason === undefined) {
          // A provider may never answer, so its progress is raced against cancellation.
          const next = events.next();
          next.catch(() => undefined);
          const step = await Promise.race([next, cancelled]);
          if (step === 'aborted') {
            stopReason = 'cancelled';
          } else if (step.done === true) {
            throw new Error('the model reply ended without an end event');
          } else if (step.value.type === 'text') {
            written += step.value.text;
            const params: ChatDeltaParams = { requestId: request.id, text: step.value.text };
            await Promise.race([
              send({ jsonrpc: '2.0', method: CHAT_DELTA_METHOD, params }),
              cancelled,
            ]);
            if (controller.signal.aborted) {
              stopReason = 'cancelled';
            }
          } else if (step.value.type === 'thinking') {
            const event = step.value;
            const block = blocks.get(event.block);
            const about = { requestId: request.id, block: event.block };
            let params: ChatThinkingParams | undefined;
            // A step that fits no block is left out, and that is said once:
            // it means the adapter broke the rule about blocks.
            const leaveOut = (): void => {
              if (!leftOut) {
                leftOut = true;
                log('a step of the thinking fitted no open block and was left out');
              }
            };
            if (event.step === 'start') {
              if (block === undefined) {
                blocks.set(event.block, { summary: '', from: elapsed() });
                params = { ...about, step: 'start' };
              } else {
                leaveOut();
              }
            } else if (block === undefined || block.elapsedMs !== undefined) {
              leaveOut();
            } else {
              if (event.step === 'text') {
                block.summary += event.text;
                params = { ...about, step: 'text', text: event.text };
              } else {
                block.elapsedMs = since(block.from);
                params = { ...about, step: 'end', elapsedMs: block.elapsedMs };
              }
            }
            if (params !== undefined) {
              await Promise.race([
                send({ jsonrpc: '2.0', method: CHAT_THINKING_METHOD, params }),
                cancelled,
              ]);
            }
            if (controller.signal.aborted) {
              stopReason = 'cancelled';
            }
          } else if (step.value.type === 'tool') {
            // Nothing is done with a tool request yet: no tools are offered.
          } else {
            // No tools are offered yet. A reply that holds a tool request
            // or result, however it ended, is a failure of the model, and
            // nothing of it is kept.
            if (
              step.value.reason === 'tool_use' ||
              step.value.parts?.some(
                (part) => part.kind === 'tool-request' || part.kind === 'tool-result',
              ) === true
            ) {
              throw new Error('the model asked for a tool though none was offered');
            }
            stopReason = step.value.reason;
            parts = step.value.parts;
            usage = step.value.usage;
            rerouted = step.value.rerouted === true;
          }
        }
      } finally {
        // Not awaited: a provider that ignores cancellation must not hold the request open.
        void Promise.resolve(events.return?.()).catch(() => undefined);
      }
      // Checked again here: a model is not always one of this code base's adapters.
      const counts: TokenUsage | undefined = usage === undefined ? undefined : checkedUsage(usage);
      let result: ChatSendResult = {
        stopReason: controller.signal.aborted ? 'cancelled' : stopReason,
        ...timing(),
        ...(counts === undefined ? {} : { usage: counts }),
      };
      // A turn the conversation did not keep, such as a reply without text,
      // adds nothing to it, so its counts say nothing about its size.
      const kept = turn.end(keptReply(result.stopReason, written, parts));
      const context = kept ? contextAfter(result.stopReason, counts, model, rerouted) : undefined;
      if (context !== undefined) {
        result = { ...result, context };
      }
      await reply(request.id, result);
    } catch (error) {
      turn.end(controller.signal.aborted ? [{ kind: 'text', text: written }] : undefined);
      if (controller.signal.aborted) {
        const result: ChatSendResult = { stopReason: 'cancelled', ...timing() };
        await reply(request.id, result);
      } else if (error instanceof ModelError) {
        // The provider's own wording stays in the log. The client gets the kind.
        log(`model request failed (${error.kind}): ${error.message}`);
        const data: ModelRequestFailedData = { kind: error.kind, ...timing() };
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
        const data: RequestTiming = timing();
        await send({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: ErrorCode.InternalError, message: 'the model request failed', data },
        });
      }
    } finally {
      // Has no effect when the turn has ended, even if the next one has begun.
      turn.end();
      running.delete(request.id);
    }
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
    if (request.method === CONVERSATION_CREATE_METHOD) {
      createConversation(request);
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
    if (conversation.busy) {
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
    ending = true;
    for (const controller of running.values()) {
      controller.abort();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, shutdownTimeoutMs);
    });
    /** Waits until a set of work is empty, also of what was added while waiting. */
    const drained = async (work: ReadonlySet<Promise<void>>): Promise<void> => {
      while (work.size > 0) {
        await Promise.all(work);
      }
    };
    const settled = (async () => {
      await drained(tasks);
      await lastWrite;
    })();
    // On a connection that failed nothing can be answered, so the requests
    // are not waited for. Work on the store is waited for in every case,
    // within the same time: when the time is over the end no longer waits,
    // and what the system has taken may still be finished after it.
    await Promise.race([settled, timedOut, connectionClosed]);
    await Promise.race([drained(maintenance), timedOut]);
    clearTimeout(timer);
    closeConnection();
  }
  if (failure !== undefined) {
    throw failure.error instanceof Error ? failure.error : new Error(describe(failure.error));
  }
}
