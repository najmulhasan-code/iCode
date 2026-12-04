import {
  type ChatMessage,
  type MessagePart,
  type Model,
  ModelError,
  type ModelEvent,
  type ModelUsage,
  messageText,
} from './model.js';
import {
  type ToolDefinition,
  type ToolRequest,
  type ToolResult,
  toolRequestsOf,
  toolRequestsProblem,
} from './tools.js';

// The loop that makes a model with tools an agent. One turn is a message of
// the person and everything done until the model asks for no more tools:
// the model replies, its tool requests are checked and run, the results go
// back, and the model replies again.
//
// Three rules hold throughout. Nothing is run from a reply that did not end
// by waiting for tools. Every request that was sent on gets exactly one
// result, which says truthfully what happened to it, so what is kept can
// always be sent to a model again. And every bound is finite: a turn ends
// by itself, with its reason.

/** What a tool gives back. */
export interface ToolOutcome {
  /** What the model is told. Bounded by the tool; cut by the loop if it is not. */
  readonly content: string;
  /** Whether the tool could not do what was asked. */
  readonly failed?: boolean;
}

/** A tool the loop can run. */
export interface Tool {
  readonly definition: ToolDefinition;
  /**
   * Whether running it can change anything: a file, or the world through a
   * command. Tools that change nothing may run side by side. One that
   * changes something runs alone and in the order the model asked.
   */
  readonly changes: boolean;
  /** The most time one run may take, in milliseconds. */
  readonly timeoutMs?: number;
  /** What is wrong with an input, for the model to correct, or nothing. */
  check?(input: Readonly<Record<string, unknown>>): string | undefined;
  /** Does the work. `signal` aborts when the turn is stopped or the time is over. */
  run(input: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ToolOutcome>;
}

/** How one tool request ended. */
export type InvocationState =
  /** The tool ran and gave a result. */
  | 'succeeded'
  /** The tool ran and said it could not do it, or broke. */
  | 'failed'
  /** Never run: the request was wrong, or the reply asked for too much. */
  | 'refused'
  /** Never run: the turn was stopped first. */
  | 'cancelled'
  /** Stopped or timed out while it ran. What it did until then is not known. */
  | 'interrupted';

/** The record of one tool request: what was asked, and how it ended. */
export interface Invocation {
  readonly key: string;
  readonly name: string;
  /** The step of the turn it belongs to, from zero. */
  readonly step: number;
  readonly state: InvocationState;
}

/** What the loop tells while it works. */
export type LoopEvent =
  | { readonly type: 'model'; readonly step: number; readonly event: ModelEvent }
  | {
      readonly type: 'tool-started';
      readonly step: number;
      readonly key: string;
      readonly name: string;
    }
  | { readonly type: 'tool-ended'; readonly step: number; readonly invocation: Invocation };

/** The bounds of a turn. Every one is finite. */
export interface LoopBounds {
  /** Replies of the model in one turn. */
  readonly maxSteps: number;
  /** Tools that change nothing, running at once. */
  readonly maxParallel: number;
  /** Steps in a row in which no tool succeeded, before the turn ends. */
  readonly maxFailedSteps: number;
  /** The time a tool may take when it states none, in milliseconds. */
  readonly toolTimeoutMs: number;
  /** The most bytes of one result that go to the model. */
  readonly maxResultBytes: number;
  /** Tokens kept free for the model's reply when the context is checked. */
  readonly replyReserveTokens: number;
}

export const DEFAULT_BOUNDS: LoopBounds = {
  maxSteps: 60,
  maxParallel: 4,
  maxFailedSteps: 5,
  toolTimeoutMs: 120_000,
  maxResultBytes: 64 * 1024,
  replyReserveTokens: 8_000,
};

/** Why a turn ended. */
export type TurnEnd =
  /** The model finished: it ended, reached its output limit, or declined. */
  | { readonly kind: 'reply'; readonly reason: 'end' | 'max_tokens' | 'refusal' }
  /** The person stopped it. */
  | { readonly kind: 'stopped' }
  /** A bound was reached. */
  | { readonly kind: 'bound'; readonly bound: 'steps' | 'failed-steps' | 'context' }
  /** A request to the model failed. */
  | { readonly kind: 'failed'; readonly error: unknown };

export interface TurnOutcome {
  readonly end: TurnEnd;
  /**
   * The messages the turn added after the person's own, in order: each
   * reply, and after a reply that asked for tools, one message with all
   * their results. Every request in them has its result.
   */
  readonly messages: readonly ChatMessage[];
  /** Every tool request of the turn that was sent on, with how it ended. */
  readonly invocations: readonly Invocation[];
  /** The counts of the last reply that gave any. */
  readonly usage?: ModelUsage;
}

export interface TurnOptions {
  readonly model: Model;
  readonly tools: readonly Tool[];
  /** The conversation up to and including the person's new message. */
  readonly messages: readonly ChatMessage[];
  /** Aborted when the person stops the turn. */
  readonly signal: AbortSignal;
  readonly memory?: Map<string, string>;
  readonly bounds?: Partial<LoopBounds>;
  /** The most input tokens the model takes, when that is known. */
  readonly contextTokens?: number;
  /** Told as things happen. The loop waits for it, so a slow listener slows the turn. */
  readonly onEvent?: (event: LoopEvent) => void | Promise<void>;
}

const STOPPED_BEFORE = 'Not run: the person stopped the turn first.';
const STOPPED_DURING =
  'Stopped by the person while it ran. What it had done until then is not known.';
const TIMED_OUT = 'Stopped: it took longer than it may. What it had done until then is not known.';

/** Text cut to a number of bytes, on a whole character, saying that it was cut. */
function bounded(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) {
    return text;
  }
  // A character that was cut in two is dropped by the decoder.
  const kept = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, maxBytes))
    .replace(/�+$/, '');
  return `${kept}\n[The result was cut here: it was ${String(bytes.length)} bytes long and ${String(maxBytes)} are given.]`;
}

/** Resolves when the signal aborts. */
function aborted(signal: AbortSignal): Promise<'aborted'> {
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

/** The parts of a reply without its tool requests: what is kept when none of them is acted on. */
function withoutRequests(parts: readonly MessagePart[]): MessagePart[] {
  return parts.filter((part) => part.kind !== 'tool-request');
}

/**
 * Runs one turn to its end. It never rejects: a failure of the model is an
 * end of the turn like any other, with what was done before it kept.
 */
export async function runTurn(options: TurnOptions): Promise<TurnOutcome> {
  const { model, tools, signal } = options;
  const bounds = { ...DEFAULT_BOUNDS, ...options.bounds };
  const definitions = tools.map((tool) => tool.definition);
  const stopped = aborted(signal);
  // Read through a function: the signal can change at any time, and a plain
  // check would tell the compiler that it never does.
  const isStopped = (): boolean => signal.aborted;
  const tell = async (event: LoopEvent): Promise<void> => {
    await options.onEvent?.(event);
  };
  const added: ChatMessage[] = [];
  const invocations: Invocation[] = [];
  let usage: ModelUsage | undefined;
  let failedSteps = 0;
  const outcome = (end: TurnEnd): TurnOutcome => ({
    end,
    messages: added,
    invocations,
    ...(usage === undefined ? {} : { usage }),
  });

  for (let step = 0; ; step += 1) {
    if (isStopped()) {
      return outcome({ kind: 'stopped' });
    }
    if (step >= bounds.maxSteps) {
      return outcome({ kind: 'bound', bound: 'steps' });
    }
    // What the last reply counted is what the next request will carry, and
    // more. When that leaves no room for a reply, the turn ends here.
    if (
      options.contextTokens !== undefined &&
      usage !== undefined &&
      usage.inputTokens + usage.outputTokens + bounds.replyReserveTokens > options.contextTokens
    ) {
      return outcome({ kind: 'bound', bound: 'context' });
    }

    // One reply of the model.
    let written = '';
    let parts: readonly MessagePart[] | undefined;
    let reason: 'end' | 'max_tokens' | 'refusal' | 'tool_use' | undefined;
    const stream = model.stream({
      messages: [...options.messages, ...added],
      signal,
      ...(definitions.length === 0 ? {} : { tools: definitions }),
      ...(options.memory === undefined ? {} : { memory: options.memory }),
    });
    const events = stream[Symbol.asyncIterator]();
    try {
      // Once the turn is stopped the provider is not asked for anything more.
      while (reason === undefined && !isStopped()) {
        // A provider may never answer, so its progress is raced against the stop.
        const next = events.next();
        next.catch(() => undefined);
        const got = await Promise.race([next, stopped]);
        if (got === 'aborted') {
          break;
        }
        if (got.done === true) {
          throw new Error('the model reply ended without an end event');
        }
        const event = got.value;
        if (event.type === 'text') {
          written += event.text;
        } else if (event.type === 'end') {
          reason = event.reason;
          parts = event.parts;
          usage = event.usage ?? usage;
        }
        await Promise.race([tell({ type: 'model', step, event }), stopped]);
      }
    } catch (error) {
      if (!isStopped()) {
        return outcome({ kind: 'failed', error });
      }
    } finally {
      // Not awaited: a provider that ignores the stop must not hold the turn open.
      void Promise.resolve(events.return?.()).catch(() => undefined);
    }
    if (isStopped() || reason === undefined) {
      // What had been written is kept as text. A request that was being
      // written is not: nothing of it was sent on.
      if (written !== '') {
        added.push({ role: 'assistant', parts: [{ kind: 'text', text: written }] });
      }
      return outcome({ kind: 'stopped' });
    }
    const reply = parts ?? (written === '' ? [] : [{ kind: 'text' as const, text: written }]);

    // A model that was offered no tools and asks for one is a failure of
    // the model. Nothing of that reply is kept.
    if (
      definitions.length === 0 &&
      (reason === 'tool_use' || reply.some((part) => part.kind === 'tool-request'))
    ) {
      return outcome({
        kind: 'failed',
        error: new Error('the model asked for a tool though none was offered'),
      });
    }

    // Only a reply that ended by waiting for tools has its requests acted on.
    if (reason !== 'tool_use') {
      const kept = withoutRequests(reply);
      // A declined reply keeps nothing, as before.
      if (reason !== 'refusal' && kept.length > 0) {
        added.push({ role: 'assistant', parts: kept });
      }
      return outcome({ kind: 'reply', reason });
    }
    const requests = toolRequestsOf(reply);
    if (requests.length === 0) {
      // It said it waits for tools and asked for none: an end like any other.
      if (reply.length > 0) {
        added.push({ role: 'assistant', parts: [...reply] });
      }
      return outcome({ kind: 'reply', reason: 'end' });
    }

    const results = await runRequests(requests, step);
    added.push({ role: 'assistant', parts: [...reply] });
    added.push({
      role: 'user',
      parts: results.map((result) => ({ kind: 'tool-result' as const, result })),
    });
    if (isStopped()) {
      return outcome({ kind: 'stopped' });
    }
    failedSteps = results.some((result) => !result.failed) ? 0 : failedSteps + 1;
    if (failedSteps >= bounds.maxFailedSteps) {
      return outcome({ kind: 'bound', bound: 'failed-steps' });
    }
  }

  /** Runs the requests of one reply, and gives one result for each, in their order. */
  async function runRequests(
    requests: readonly ToolRequest[],
    step: number,
  ): Promise<readonly ToolResult[]> {
    const results = new Map<string, ToolResult>();
    const settle = async (
      request: ToolRequest,
      state: InvocationState,
      content: string,
    ): Promise<void> => {
      results.set(request.key, {
        requestKey: request.key,
        content: bounded(content, bounds.maxResultBytes),
        failed: state !== 'succeeded',
      });
      const invocation: Invocation = { key: request.key, name: request.name, step, state };
      invocations.push(invocation);
      await tell({ type: 'tool-ended', step, invocation });
    };
    const runOne = async (request: ToolRequest, tool: Tool): Promise<void> => {
      if (request.state !== 'valid') {
        return;
      }
      if (isStopped()) {
        await settle(request, 'cancelled', STOPPED_BEFORE);
        return;
      }
      await tell({ type: 'tool-started', step, key: request.key, name: request.name });
      // Its own signal: the stop of the turn, or its time being over.
      const own = new AbortController();
      const stop = (): void => {
        own.abort();
      };
      signal.addEventListener('abort', stop, { once: true });
      // In an object: it is set from the timer, which the compiler does not follow.
      const time = { over: false };
      const timer = setTimeout(() => {
        time.over = true;
        own.abort();
      }, tool.timeoutMs ?? bounds.toolTimeoutMs);
      try {
        const running = tool.run(request.input, own.signal);
        running.catch(() => undefined);
        // A tool that ignores its signal must not hold the turn open.
        const got = await Promise.race([running, aborted(own.signal)]);
        if (got === 'aborted') {
          await settle(request, 'interrupted', time.over ? TIMED_OUT : STOPPED_DURING);
        } else {
          await settle(request, got.failed === true ? 'failed' : 'succeeded', got.content);
        }
      } catch {
        // What a tool throws is not passed on: it may hold anything.
        await settle(
          request,
          own.signal.aborted ? 'interrupted' : 'failed',
          own.signal.aborted ? (time.over ? TIMED_OUT : STOPPED_DURING) : 'The tool failed.',
        );
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    };

    const problem = toolRequestsProblem(requests);
    // Runs of tools that change nothing are taken together, a few at once.
    // A tool that changes something waits for all before it, and runs alone.
    let batch: Promise<void>[] = [];
    const drain = async (): Promise<void> => {
      await Promise.all(batch);
      batch = [];
    };
    for (const request of requests) {
      const tool = tools.find((candidate) => candidate.definition.name === request.name);
      if (problem !== undefined) {
        await settle(request, 'refused', `Not run: ${problem}.`);
      } else if (request.state !== 'valid') {
        await settle(request, 'refused', `Not run: ${request.problem}.`);
      } else if (tool === undefined) {
        await settle(request, 'refused', `Not run: there is no tool named ${request.name}.`);
      } else {
        const wrong = tool.check?.(request.input);
        if (wrong !== undefined) {
          await settle(request, 'refused', `Not run: ${wrong}.`);
        } else if (tool.changes) {
          await drain();
          await runOne(request, tool);
        } else {
          if (batch.length >= bounds.maxParallel) {
            await drain();
          }
          batch.push(runOne(request, tool));
        }
      }
    }
    await drain();
    return requests.map(
      (request) =>
        results.get(request.key) ?? {
          requestKey: request.key,
          content: STOPPED_BEFORE,
          failed: true,
        },
    );
  }
}

/** Whether a failure of a turn is one of the model, with a kind a client can act on. */
export function isModelFailure(error: unknown): error is ModelError {
  return error instanceof ModelError;
}

/** The text of the last reply of a turn, for whoever shows only that. */
export function lastReplyText(messages: readonly ChatMessage[]): string {
  const last = messages.findLast((message) => message.role === 'assistant');
  return last === undefined ? '' : messageText(last);
}
