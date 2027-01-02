import {
  type CodeBlock,
  codeBlocks,
  type Drawing,
  type DrawingKind,
  type DrawingProblem,
} from '@icode/protocol';
import { randomUUID } from 'node:crypto';
import { type NotDrawn, correctNote, notDrawnNote, withoutBlocks } from './drawings.js';
import { weightOf } from '../images/images.js';
import {
  type ChatMessage,
  type Effort,
  type MessagePart,
  type Model,
  ModelError,
  type ModelEvent,
  type ModelUsage,
  messageText,
} from '../providers/model.js';
import { STOPPED_DURING, type SentMessage } from './sentMessages.js';
import { MAX_TIMER_MS, orStopped, readReply } from '../providers/replyReader.js';
import { SHORTEN_STEP, isTimeToShorten, writeNote } from '../context/shortening.js';
import {
  type ChangedFiles,
  type ToolDefinition,
  type ToolRequest,
  MAX_TOOL_REQUESTS,
  TOO_MANY_TOOL_REQUESTS,
  type ToolResult,
  WHAT_IT_DID_IS_NOT_KNOWN,
  isToolName,
  toolRequestsOf,
  toolRequestsProblem,
  unpairedTools,
} from '../tools/tools.js';

// The loop that makes a model with tools an agent. One turn is a message of
// the person and everything done until the model asks for no more tools:
// the model replies, its tool requests are checked and run, the results go
// back, and the model replies again.
//
// Four rules hold throughout. Nothing is run from a reply that did not end
// by waiting for tools. Every request that is kept gets exactly one result,
// which says truthfully what happened to it, so what a turn keeps can
// always be sent to a model again. Every bound is finite: a turn ends by
// itself, with its reason. And the turn always comes to an answer: whatever
// a tool, a listener or a model does, what was done before is given back.

export interface ToolOutcome {
  /** What the model is told. Bounded by the tool; cut by the loop if it is not. */
  readonly content: string;
  /** Whether the tool could not do what was asked. */
  readonly failed?: boolean;
  /**
   * How it went, in a few words for the person, such as the number of
   * lines read. Never what the tool returns to the model.
   */
  readonly summary?: string;
  /**
   * What the tool got, for the person to read with its end: what a command
   * wrote, or what a search found.
   */
  readonly output?: string;
  /** The files it changed, kept with its result for when the conversation is made shorter. */
  readonly changed?: ChangedFiles;
  /**
   * Called by the loop, once, when this result goes to the model whole.
   * It is not called for a result that was cut or left out for want of
   * room, nor for a run that was stopped. A tool that keeps what a
   * conversation was shown notes it here, and not when it ran.
   */
  readonly delivered?: () => void;
}

/**
 * A change a tool has worked out and not made. The person is shown it and
 * decides; only then is it made.
 */
export interface Proposal {
  /** What the person is asked about, as the tool words it. The loop passes it on unread. */
  readonly ask: unknown;
  /**
   * Makes exactly the change that was shown, or nothing. Once it has begun
   * it is not left behind when the turn is stopped: the loop waits for it,
   * so that what is told about it is what happened. `stop` aborts when
   * the turn is stopped: work that can be ended then, such as a command
   * that runs, ends it and tells what happened until then. `progress`
   * tells the person what the work has written so far, such as the end of
   * a command's output, each time in place of the time before; it is not
   * heard once the work has ended. `mayBegin` is asked by work that gets
   * something ready first, such as a command, right before it begins: after
   * a no it does nothing, and what it answers is not used.
   */
  apply(
    stop?: AbortSignal,
    progress?: (output: string) => void,
    mayBegin?: () => boolean,
  ): Promise<ToolOutcome>;
  /**
   * Of several requests that were worked out as one change, those that do not
   * fit, by their place, with what is wrong: they are no part of what the
   * person is asked about.
   */
  readonly leftOut?: ReadonlyMap<number, ToolOutcome>;
}

export type ApprovalDecision =
  /** `said` is what the person agreed with, when they wrote it. The model is told it with the result. */
  | {
      readonly accept: true;
      readonly said?: string;
      readonly after?: number;
    }
  /**
   * `why` is worded by whoever asked, for the model, when it is more than a
   * refusal. `said` is what the person wrote in place of a yes, in their
   * own words: the model is told it as theirs.
   */
  | {
      readonly accept: false;
      readonly why?: string;
      readonly said?: string;
      /** The number of the last message the person had sent when they answered, where they did. */
      readonly after?: number;
      /**
       * Set when `said` was read as an answer: whether it was read as a clear
       * no, or as something else, such as a question, or could not be read.
       */
      readonly meant?: 'no' | 'other' | 'unread';
      /** Set when nobody decided: a message of the person came first, for the model to read. */
      readonly held?: true;
      /** Set when they were not asked: what they said about this before has no answer yet. */
      readonly unanswered?: true;
    };

export interface ApprovalRequest {
  readonly key: string;
  readonly name: string;
  readonly step: number;
  readonly ask: unknown;
  /**
   * Takes what the person wrote as soon as it is there, before it is read:
   * a turn stopped while it is read keeps their words with the request.
   */
  heard?(said: string, after?: number): void;
}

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
  /** What an input has the tool work on, in a few words for the person, such as a path. */
  target?(input: Readonly<Record<string, unknown>>): string | undefined;
  /**
   * Does the work. `signal` aborts when the turn is stopped or the time is
   * over, and the tool must then stop what it does, a process it started
   * included. Whatever it answers after that is not used: the run is told
   * as interrupted, with its outcome not known.
   */
  run(input: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ToolOutcome>;
  /**
   * For a tool whose change the person approves first. It works out the
   * change and makes nothing of it: it gives a proposal, or says why there
   * is none. A tool that has this is never run by `run`, runs alone like
   * any tool that changes something, and changes nothing at all where
   * nobody can be asked. `more` are the inputs of the requests right after
   * it that `joins` takes with it: all of them are then one change, about
   * which the person is asked once.
   */
  prepare?(
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    more?: readonly Readonly<Record<string, unknown>>[],
  ): Promise<Proposal | ToolOutcome>;
  /** Whether a request is one change with the one before it, such as two edits of one file. */
  joins?(
    before: Readonly<Record<string, unknown>>,
    input: Readonly<Record<string, unknown>>,
  ): boolean;
  /**
   * Whether what it worked out may be asked about in one question with the
   * changes of other files right before and after it. Left out: never.
   */
  askedTogether?(ask: unknown): boolean;
}

export type InvocationState =
  /** The tool ran and gave a result. */
  | 'succeeded'
  /** The tool ran and said it could not do it, or broke. */
  | 'failed'
  /** Never run: the request was wrong, or could not be run now. */
  | 'refused'
  /** Never run: the turn was stopped first. */
  | 'cancelled'
  /** Stopped or timed out while it ran. What it did until then is not known. */
  | 'interrupted';

export interface Invocation {
  readonly key: string;
  readonly name: string;
  /** The step of the turn it belongs to, from zero. */
  readonly step: number;
  readonly state: InvocationState;
}

export type LoopEvent =
  | {
      readonly type: 'model';
      readonly step: number;
      readonly event: Exclude<ModelEvent, { type: 'kept' }>;
    }
  | {
      readonly type: 'tool-started';
      readonly step: number;
      readonly key: string;
      readonly name: string;
      /** What the tool works on, as the tool words it. */
      readonly target?: string;
    }
  | {
      /** What a running tool wrote so far, for the person: in place of what was told before. */
      readonly type: 'tool-output';
      readonly step: number;
      readonly key: string;
      readonly name: string;
      readonly output: string;
    }
  | {
      readonly type: 'tool-ended';
      readonly step: number;
      readonly invocation: Invocation;
      /** How it went, as the tool words it. */
      readonly summary?: string;
      /** What a command wrote, for the person. */
      readonly output?: string;
    }
  | {
      /** The reply of this step corrects a drawing. Told before that reply is added. */
      readonly type: 'redrawn';
      readonly step: number;
      readonly was: Drawing;
      readonly now: Drawing;
      /** The place of the failed one among the code blocks of all replies of the turn, from zero. */
      readonly from: number;
      /** The place of the new one among the code blocks of this reply, from zero. */
      readonly to: number;
    };

/** The bounds of a turn. Every one is a whole number above zero. */
export interface LoopBounds {
  /** Replies of the model in one turn. */
  readonly maxSteps: number;
  /** Tools that change nothing, running at once. */
  readonly maxParallel: number;
  /** Steps in a row in which no tool succeeded, before the turn ends. */
  readonly maxFailedSteps: number;
  /** The time a tool may take when it states none, in milliseconds. */
  readonly toolTimeoutMs: number;
  /**
   * The longest a model may send nothing while it is asked, in
   * milliseconds. Silence is what is measured, and not the length of a
   * reply: a long reply that keeps coming is in order, and one that stops
   * coming is not. Long, because a model that thinks may send nothing for
   * minutes before its first word.
   */
  readonly modelSilenceMs: number;
  /** The most bytes of one result that go to the model. */
  readonly maxResultBytes: number;
  /** The most bytes of all results of one step together. */
  readonly maxStepResultBytes: number;
  /** Tokens kept free for the model's reply when the context is checked. */
  readonly replyReserveTokens: number;
  /**
   * How often in one turn the model is asked to correct drawings. More than
   * once, because what reads a drawing often names its first mistake only.
   */
  readonly maxCorrections: number;
}

const DEFAULT_BOUNDS: LoopBounds = {
  maxSteps: 60,
  maxParallel: 4,
  maxFailedSteps: 5,
  toolTimeoutMs: 120_000,
  modelSilenceMs: 600_000,
  maxResultBytes: 64 * 1024,
  maxStepResultBytes: 256 * 1024,
  replyReserveTokens: 8_000,
  maxCorrections: 2,
};

/**
 * How many bytes of text are counted as one token when room is worked out.
 * Low on purpose: text that takes more tokens than its bytes suggest must
 * not be let in on a guess.
 */
const BYTES_PER_TOKEN = 3;

/** Room kept for the words that say a result was cut, so that a cut result still fits. */
const CUT_NOTE_BYTES = 512;

/** The most bytes the words that say a result was cut take. */
const CUT_WORDS_BYTES = 96;

/**
 * What every request keeps for its result even when no room is left: enough
 * to say that the tool ran, or why it did not. So the results of a step can
 * be larger than its room by this much for each request and no more. A
 * reply keeps a bounded number of requests, so the room kept for the reply
 * of the model covers it.
 */
const MIN_RESULT_BYTES = 256;

/** The bounds to use: each one given is taken when it is a whole number above zero. */
function checkedBounds(given: Partial<LoopBounds> | undefined): LoopBounds {
  const bounds: Record<string, number> = { ...DEFAULT_BOUNDS };
  for (const [name, value] of Object.entries(given ?? {})) {
    if (name in DEFAULT_BOUNDS && Number.isSafeInteger(value) && value > 0) {
      bounds[name] = value;
    }
  }
  return bounds as unknown as LoopBounds;
}

export type TurnEnd =
  /** The model finished: it ended, reached its output limit, or declined. */
  | { readonly kind: 'reply'; readonly reason: 'end' | 'max_tokens' | 'refusal' }
  /** The person stopped it. */
  | { readonly kind: 'stopped' }
  /** A bound was reached. */
  | { readonly kind: 'bound'; readonly bound: 'steps' | 'failed-steps' | 'context' }
  /** A request to the model failed, or something broke. */
  | { readonly kind: 'failed'; readonly error: unknown };

export interface TurnOutcome {
  readonly end: TurnEnd;
  /**
   * The messages the turn added after the person's own, in order: each
   * reply, and after a reply that asked for tools, one message with all
   * their results. Every request in them has its result.
   */
  readonly messages: readonly ChatMessage[];
  /** Every tool request of the turn that was answered, in the order asked, with how it ended. */
  readonly invocations: readonly Invocation[];
  /**
   * The counts of the last reply of the turn, when the turn ended with a
   * reply or at a bound and that reply gave counts. They are of that one
   * request to the model, not of the whole turn.
   */
  readonly usage?: ModelUsage;
  /** About how many tokens the conversation takes now, when the model has counted it. */
  readonly size?: number;
  /** What the model is to be told with the next message: its drawings that failed and stayed so. */
  readonly note?: string;
}

export interface TurnOptions {
  readonly model: Model;
  readonly tools: readonly Tool[];
  /** Standing instructions for the model, the same in every request of the turn. */
  readonly system?: string;
  /** The conversation up to and including the person's new message. */
  readonly messages: readonly ChatMessage[];
  /** Aborted when the person stops the turn. */
  readonly signal: AbortSignal;
  readonly memory?: Map<string, string>;
  /** The effort the person chose for the turn, the same in every request of it. */
  readonly effort?: Effort;
  readonly bounds?: Partial<LoopBounds>;
  /** The most input tokens the model takes, when that is known. Read anew before each request. */
  readonly contextTokens?: number | undefined;
  /** About how many tokens `messages` take, when that is known. */
  readonly size?: number | undefined;
  /**
   * Makes the conversation shorter for the model, given the note the model
   * wrote about it and the messages the turn added until now. Gives what to
   * send in place of all of them, or nothing when that is not shorter.
   * Without it no note is asked for.
   */
  readonly shorten?: (
    note: string,
    added: readonly ChatMessage[],
  ) => Promise<readonly ChatMessage[] | undefined>;
  /**
   * The runs of tools that were stopped or timed out and have not ended
   * yet. Given by whoever runs several turns of one conversation, so that a
   * tool that changes something is not started beside one that is still
   * going from an earlier turn.
   */
  readonly unsettled?: Set<Promise<unknown>>;
  /** Told as things happen. The loop waits for it, so a slow listener slows the turn. */
  readonly onEvent?: (event: LoopEvent) => void | Promise<void>;
  /**
   * Asks the person about a change, and waits as long as they take. The
   * signal aborts when the turn is stopped, and the wait is then over as a
   * refusal, whatever is answered afterwards. Without it no tool that
   * prepares a change makes one. `more` are changes asked about in the same
   * question: there is then one decision for each, in their order.
   */
  readonly approve?: (
    asked: ApprovalRequest,
    signal: AbortSignal,
    more: readonly ApprovalRequest[],
  ) => Promise<ApprovalDecision | readonly ApprovalDecision[]>;
  /**
   * Told each message the turn adds, as it is added and in order: a reply
   * that asks for tools before the first of them runs, and the message of
   * their results once the last result is cut to size. The loop waits for
   * it, so that a message is kept before what follows it happens, and only
   * a stop ends that wait: after a stop no tool starts and no change is
   * made. A listener that fails changes nothing of the turn.
   */
  readonly onMessage?: (message: ChatMessage) => void | Promise<void>;
  /**
   * Asked right before a tool changes something: before it runs, or after
   * the person's yes and before the change is made. An answer that is a
   * text refuses the change, and the model is told that text as the reason.
   */
  readonly beforeChange?: () => Promise<string | undefined>;
  /**
   * Asked after the tools of a reply ran, with the requests and their
   * results in order: the notes iCode adds after those results, such as the
   * project rules of a folder a tool worked in. A listener that fails adds
   * nothing.
   */
  readonly notesAfter?: (
    requests: readonly ToolRequest[],
    results: readonly ToolResult[],
  ) => Promise<readonly string[]>;
  /**
   * What the person sends while the turn runs. The model is given all that
   * waits after the results of its tools, so before its next step. While
   * something waits, no command is begun: it may be about that command.
   * What comes in the last step a turn may have is left waiting.
   */
  readonly sent?: {
    readonly waiting: boolean;
    /** Gives what waits, in order. It waits no longer. */
    read(): readonly SentMessage[];
    /** Told once the model has begun to answer a request that held these. */
    given(messages: readonly SentMessage[]): void;
  };
  /**
   * Where the replies are drawn. When the model has finished, the drawings
   * of the turn are checked, and it is asked to correct those that failed. Its
   * correction is told as `redrawn`, not as text: only words beside the
   * drawings are. Whatever comes in between, such as a stop, the reply that
   * was there stays the reply of the turn.
   */
  readonly drawings?: {
    readonly kinds: readonly DrawingKind[];
    /** Has the client draw, and gives what is wrong with those that failed. */
    check(drawings: readonly Drawing[], signal: AbortSignal): Promise<readonly DrawingProblem[]>;
  };
}

type ValidRequest = ToolRequest & { readonly state: 'valid' };

const STOPPED_BEFORE = 'Not run: the person stopped the turn first.';
const TIMED_OUT = `Stopped: it took longer than it may. ${WHAT_IT_DID_IS_NOT_KNOWN}`;
const STILL_RUNNING =
  'Not run: a tool that was stopped earlier has not ended yet, and this one changes something.';
const NOT_APPLIED_STOPPED = 'Not applied: the person stopped the turn first. Nothing was changed.';
const NOT_PREPARED_IN_TIME =
  'Not applied: working out the change took longer than it may. Nothing was changed.';
const NOBODY_TO_ASK =
  'Not applied: a change needs the approval of the person, and nobody can be asked here.';
const NOT_ASKED = 'Not applied: the person could not be asked. Nothing was changed.';
const PERSON_REFUSED = 'Not applied: the person refused this change. Nothing was changed.';
const SAID_NO =
  'Do not do it, and do not try to reach the same end another way. Say in a few words where that leaves the task.';
const SAID_OTHER =
  'That is no clear yes or no to exactly this. Answer what they ask in the text of your reply, since they do not see your thinking, or do what they say. When it is still needed after that, or in another form, ask with the tool again. Word a question so that yes means do it.';
const SAID_UNREAD =
  'Their answer could not be read, so it is not known what they decided. Ask with the tool again when it is still needed, and tell them that a plain "yes" works.';
const UNANSWERED =
  'Not done, and the person was not asked: they said something about exactly this, and you have neither answered nor done it. Answer in the text of your reply first. Then ask with the tool again if it is still needed.';
const AS_ONE =
  'Part of one change with an earlier edit of this file, the first in this row that fits: the result of that one counts for this one too.';
const ANSWERED_FIRST =
  'Not done: the person answered an earlier question first. Ask again if it is still needed.';
const HELD =
  'Not run yet: the person sent a message while you worked, and it may be about this. Act on it first: it follows these results, unless they took it back. Then ask for this again if it is still right.';
const HELD_FIRST =
  'Not done yet: a command before it waits for a message the person sent. Ask again if it is still needed.';
const BROKE_APPLYING = `The tool failed while it made the change. ${WHAT_IT_DID_IS_NOT_KNOWN}`;
const NO_ROOM = 'The tool ran. Its result is left out: there is no room left for it in this step.';
const NOT_CLEARED = 'whether it may go ahead could not be asked';

/**
 * Text cut to a number of bytes, on a whole character, saying that it was
 * cut. The words that say so are counted: what is returned is never longer
 * than the number given, which is taken as no less than the least a result
 * keeps.
 */
function bounded(text: string, maxBytes: number): string {
  const most = Math.max(maxBytes, MIN_RESULT_BYTES);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= most) {
    return text;
  }
  // A character that was cut in two is dropped by the decoder.
  const kept = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, most - CUT_WORDS_BYTES))
    .replace(/�+$/, '');
  return `${kept}\n[The result was cut here: ${String(Buffer.byteLength(kept))} of its ${String(bytes.length)} bytes are given.]`;
}

/** The parts of a reply that are kept: text that says something, and what belongs to the provider. */
function keptParts(parts: readonly MessagePart[], withRequests: boolean): MessagePart[] {
  return parts.filter((part) =>
    part.kind === 'text'
      ? part.text.trim() !== ''
      : part.kind === 'provider' || (withRequests && part.kind === 'tool-request'),
  );
}

/**
 * Runs one turn to its end. It never rejects: a failure of the model, of a
 * tool or of a listener is an end of the turn like any other, with what was
 * done before it kept.
 */
export async function runTurn(options: TurnOptions): Promise<TurnOutcome> {
  const { model, tools, signal } = options;
  const bounds = checkedBounds(options.bounds);
  const definitions = tools.map((tool) => tool.definition);
  // One name for every request of this reply, and for no other reply.
  const replyName = randomUUID();
  const unsettled = options.unsettled ?? new Set<Promise<unknown>>();
  // Read through a function: the signal can change at any time, and a plain
  // check would tell the compiler that it never does.
  const isStopped = (): boolean => signal.aborted;
  /** Tells a listener, and is not undone by one that fails or by a stop while it is told. */
  const tell = async (event: LoopEvent): Promise<void> => {
    try {
      await orStopped(Promise.resolve(options.onEvent?.(event)), signal);
    } catch {
      // A listener that fails changes nothing of what the turn does.
    }
  };
  const added: ChatMessage[] = [];
  /** Adds a message to the turn, and waits until it was told. */
  const add = async (message: ChatMessage): Promise<void> => {
    added.push(message);
    try {
      await orStopped(
        Promise.resolve().then(() => options.onMessage?.(message)),
        signal,
      );
    } catch {
      // A listener that fails changes nothing of what the turn does.
    }
  };
  const invocations: Invocation[] = [];
  /** The counts of the last reply, for the room that is left. */
  let counted: ModelUsage | undefined;
  /** About how many tokens the conversation took when it was last counted, when that is known. */
  let size = options.size;
  /** The bytes of the results that were added since then. */
  let since = 0;
  const used = (): number | undefined =>
    size === undefined ? undefined : size + Math.ceil(since / BYTES_PER_TOKEN);
  /** What the model is sent, before the messages of this turn from `from` on. */
  let before = options.messages;
  let from = 0;
  const sent = (): readonly ChatMessage[] => [
    ...before,
    ...added.slice(from),
    ...(asksToCorrect === undefined ? [] : [asksToCorrect]),
  ];
  /** Whether making the conversation shorter failed. It is then left as it is in this turn. */
  let staysLong = options.shorten === undefined;
  /** One message alone holds nothing that could go. */
  const canShorten = (): boolean => !staysLong && sent().length > 1;
  let failedSteps = 0;
  /** The number of the last message the person had sent when they answered about a request, by its key. */
  const lastSent = new Map<string, number>();
  /** Whether the person answered a question with neither yes nor no in this step. */
  let talked = false;
  /** How many code blocks of the turn's replies were looked at for drawings. */
  let checked = 0;
  let corrections = 0;
  /** The drawings the model was asked to correct and has not written again, each with its place. */
  let toCorrect: readonly (NotDrawn & { readonly from: number })[] = [];
  /** That request, until a reply to it is there. */
  let asksToCorrect: ChatMessage | undefined;
  /** The drawings that failed and that no message of the turn tells the model of. */
  let untold: readonly NotDrawn[] = [];
  const outcome = (end: TurnEnd): TurnOutcome => {
    // Whatever happened, what is given back can be sent to a model again.
    while (added.length > 0 && unpairedTools([...options.messages, ...added]) !== undefined) {
      added.pop();
    }
    const usage = end.kind === 'reply' || end.kind === 'bound' ? counted : undefined;
    const now = used();
    return {
      end,
      messages: added,
      invocations,
      ...(usage === undefined ? {} : { usage }),
      ...(now === undefined ? {} : { size: now }),
      ...(untold.length === 0 ? {} : { note: notDrawnNote(untold) }),
    };
  };
  const failure = (words: string): TurnOutcome =>
    outcome({ kind: 'failed', error: new Error(words) });

  try {
    const names = definitions.map((definition) => definition.name);
    if (!names.every(isToolName) || new Set(names).size !== names.length) {
      return failure('the tools that are offered are not each named, with a name of their own');
    }
    return await steps();
  } catch (error) {
    return outcome({ kind: 'failed', error });
  }

  function common() {
    return {
      ...(options.system === undefined ? {} : { system: options.system }),
      ...(definitions.length === 0 ? {} : { tools: definitions }),
      ...(options.memory === undefined ? {} : { memory: options.memory }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      reply: replyName,
    };
  }

  /**
   * Has the model write a note of the conversation, and goes on from it.
   * When it cannot be done nothing has changed, the person is told why, and
   * it is not tried again in this turn. Says whether it was done.
   */
  async function shorten(step: number, refused: boolean): Promise<boolean> {
    const about = { key: randomUUID(), name: SHORTEN_STEP, step };
    await tell({ type: 'tool-started', ...about });
    const wrote = await writeNote(
      model,
      { ...common(), messages: sent() },
      refused,
      signal,
      bounds.modelSilenceMs,
    );
    let why: string | undefined;
    if (wrote !== 'stopped') {
      const shorter = 'note' in wrote ? await options.shorten?.(wrote.note, added) : undefined;
      if (shorter === undefined) {
        why = 'failed' in wrote ? wrote.failed : 'the note did not make it shorter';
      } else {
        before = shorter;
        from = added.length;
        size = undefined;
        since = 0;
      }
    }
    staysLong = why !== undefined;
    await tell({
      type: 'tool-ended',
      step,
      invocation: {
        ...about,
        state: wrote === 'stopped' ? 'interrupted' : staysLong ? 'failed' : 'succeeded',
      },
      ...(why === undefined ? {} : { summary: why }),
    });
    return wrote !== 'stopped' && !staysLong;
  }

  /** Adds a reply of the model, after what it was asked to correct when it answers that. */
  async function addReply(message: ChatMessage): Promise<void> {
    if (asksToCorrect !== undefined) {
      const asked = asksToCorrect;
      asksToCorrect = undefined;
      untold = [];
      await add(asked);
    }
    await add(message);
  }

  /**
   * Has the drawings of the turn checked that were not yet. When some
   * failed, says whether the model is asked to correct them now. It is not
   * when it was asked often enough, when the person wrote something it has to
   * read first, or when there is no room for it.
   */
  async function hasToCorrect(step: number): Promise<boolean> {
    // One it was asked to correct and left out is not asked for again.
    toCorrect = [];
    const checker = options.drawings;
    if (checker === undefined) {
      return false;
    }
    const blocks = added.flatMap((message) =>
      message.role === 'assistant' ? codeBlocks(messageText(message)) : [],
    );
    const drawings = blocks.flatMap(({ word, text, closed }, from) => {
      const kind = checker.kinds.find((one) => one === word);
      return kind === undefined || from < checked
        ? []
        : [{ from, closed, drawing: { kind, text } }];
    });
    checked = blocks.length;
    if (drawings.length === 0) {
      return false;
    }
    let problems: readonly DrawingProblem[] | 'aborted';
    try {
      problems = await orStopped(
        checker.check(
          drawings.map(({ drawing }) => drawing),
          signal,
        ),
        signal,
      );
    } catch {
      return false;
    }
    if (problems === 'aborted' || isStopped()) {
      return false;
    }
    const wrong = new Map(problems.map((problem) => [problem.drawing, problem]));
    const failed = drawings.flatMap(({ from, closed, drawing }, place) => {
      const problem = wrong.get(place);
      return problem === undefined ? [] : [{ ...problem, from, drawing, open: !closed }];
    });
    untold = failed;
    if (
      failed.length === 0 ||
      corrections >= bounds.maxCorrections ||
      step + 1 >= bounds.maxSteps ||
      options.sent?.waiting === true
    ) {
      return false;
    }
    const text = correctNote(failed);
    const size = used();
    if (
      options.contextTokens !== undefined &&
      size !== undefined &&
      size + Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN) + bounds.replyReserveTokens >
        options.contextTokens
    ) {
      return false;
    }
    corrections += 1;
    toCorrect = failed;
    asksToCorrect = { role: 'user', parts: [{ kind: 'text', text, note: true }] };
    return true;
  }

  /**
   * Tells what a reply to that request holds. Its drawings take the places of
   * the failed ones in their order, and any other words are told as text.
   */
  async function tellCorrected(step: number, text: string): Promise<void> {
    const kinds = options.drawings?.kinds ?? [];
    const blocks = codeBlocks(text);
    const left = [...toCorrect];
    const placed: CodeBlock[] = [];
    for (const [to, block] of blocks.entries()) {
      const kind = kinds.find((one) => one === block.word);
      const failed = kind === undefined ? undefined : left.shift();
      if (kind !== undefined && failed !== undefined) {
        placed.push(block);
        await tell({
          type: 'redrawn',
          step,
          was: failed.drawing,
          now: { kind, text: block.text },
          from: failed.from,
          to,
        });
      }
    }
    toCorrect = left;
    const words = withoutBlocks(text, placed);
    if (words !== '') {
      await tell({ type: 'model', step, event: { type: 'text', text: `\n\n${words}` } });
    }
  }

  async function steps(): Promise<TurnOutcome> {
    /** The step whose request the provider refused as too long. */
    let refusedAt: number | undefined;
    /** What the person sent that no request the model answered has held yet. */
    let toGive: readonly SentMessage[] = [];
    for (let step = 0; ; step += 1) {
      if (isStopped()) {
        return outcome({ kind: 'stopped' });
      }
      if (step >= bounds.maxSteps) {
        return outcome({ kind: 'bound', bound: 'steps' });
      }
      // What the last reply counted is what the next request will carry,
      // with the results added since.
      const carried = used();
      if (
        asksToCorrect === undefined &&
        canShorten() &&
        carried !== undefined &&
        isTimeToShorten(carried, options.contextTokens, step === 0)
      ) {
        await shorten(step, false);
        if (isStopped()) {
          return outcome({ kind: 'stopped' });
        }
      }
      // When that leaves no room for a reply, the turn ends here.
      const asks = used();
      if (
        asksToCorrect === undefined &&
        options.contextTokens !== undefined &&
        counted !== undefined &&
        asks !== undefined &&
        asks + bounds.replyReserveTokens > options.contextTokens
      ) {
        return outcome({ kind: 'bound', bound: 'context' });
      }

      // One reply of the model. One that corrects drawings is told once it is
      // whole, and one that is cut off or fails counts as not written.
      const corrects = toCorrect.length > 0;
      let written = '';
      /** Gives what goes back with the text written so far, should the reply be stopped. */
      let beside: (() => MessagePart) | undefined;
      let parts: readonly MessagePart[] | undefined;
      let reason: 'end' | 'max_tokens' | 'refusal' | 'tool_use' | undefined;
      try {
        const end = await readReply(
          model,
          { ...common(), messages: sent() },
          signal,
          bounds.modelSilenceMs,
          (event) => {
            if (toGive.length > 0) {
              options.sent?.given(toGive);
              toGive = [];
            }
            if (event.type === 'kept') {
              beside = event.part;
              return;
            }
            if (event.type === 'text') {
              written += event.text;
              if (corrects) {
                return;
              }
            }
            return tell({ type: 'model', step, event });
          },
        );
        if (end !== undefined) {
          reason = end.reason;
          parts = end.parts;
          counted = end.usage;
          size = counted === undefined ? undefined : counted.inputTokens + counted.outputTokens;
          since = 0;
        }
      } catch (error) {
        if (corrects && !isStopped()) {
          return outcome({ kind: 'reply', reason: 'end' });
        }
        // Refused as too long: asked once more when it can be made shorter.
        const tooLong = error instanceof ModelError && error.kind === 'context_overflow';
        if (tooLong && written === '' && canShorten() && refusedAt !== step) {
          refusedAt = step;
          if (await shorten(step, true)) {
            step -= 1;
            continue;
          }
        }
        if (!isStopped()) {
          return outcome({ kind: 'failed', error });
        }
      }
      if (isStopped() || reason === undefined) {
        // What had been written is kept as text, with what the provider
        // needs back beside it. A request that was being written is not:
        // nothing of it was sent on.
        if (written.trim() !== '' && !corrects) {
          const text = { kind: 'text' as const, text: written };
          await add({
            role: 'assistant',
            parts: beside === undefined ? [text] : [beside(), text],
          });
        }
        return outcome({ kind: 'stopped' });
      }
      const reply = parts ?? (written === '' ? [] : [{ kind: 'text' as const, text: written }]);
      const requests = toolRequestsOf(reply);
      if (corrects) {
        if (reason !== 'end' && reason !== 'tool_use') {
          return outcome({ kind: 'reply', reason: 'end' });
        }
        await tellCorrected(step, messageText({ role: 'assistant', parts: reply }));
      }

      // A reply never holds the answer to a tool, and a model that was
      // offered no tools never asks for one. Either is a failure of the
      // model, and nothing of that reply is kept.
      if (reply.some((part) => part.kind === 'tool-result')) {
        return failure('the reply of the model holds the result of a tool');
      }
      if (definitions.length === 0 && (reason === 'tool_use' || requests.length > 0)) {
        return failure('the model asked for a tool though none was offered');
      }

      /** Keeps the reply as what the model said, without anything it asked for. */
      const keepAsSaid = async (): Promise<void> => {
        const kept = keptParts(reply, false);
        if (kept.some((part) => part.kind === 'text')) {
          await addReply({ role: 'assistant', parts: kept });
        }
      };
      // Only a reply that ended by waiting for tools has its requests acted on.
      if (reason !== 'tool_use') {
        // A declined reply keeps nothing.
        if (reason !== 'refusal') {
          await keepAsSaid();
        }
        if (reason === 'end' && (await hasToCorrect(step))) {
          continue;
        }
        return outcome({ kind: 'reply', reason });
      }
      if (requests.length === 0) {
        // It said it waits for tools and asked for none: an end like any other.
        await keepAsSaid();
        if (await hasToCorrect(step)) {
          continue;
        }
        return outcome({ kind: 'reply', reason: 'end' });
      }
      // A request that was cut off is never answered, so a reply that holds
      // one cannot be acted on at all: it was cut, whatever it says.
      if (requests.some((request) => request.state === 'incomplete')) {
        await keepAsSaid();
        return outcome({ kind: 'reply', reason: 'max_tokens' });
      }
      // Requests that cannot be told apart cannot each be answered.
      const keys = requests.map((request) => request.key);
      if (keys.includes('') || new Set(keys).size !== keys.length) {
        await keepAsSaid();
        return failure('the tool requests of the reply cannot be told apart');
      }

      // The reply is added before its first tool runs: what a tool changes
      // is then always preceded by the request that asked for it.
      await addReply({ role: 'assistant', parts: keptParts(reply, true) });
      let results: readonly ToolResult[];
      try {
        results = await runRequests(requests, step);
      } catch {
        // When running them breaks, the reply that was told still gets its
        // results, so that what was kept can be sent again.
        results = requests.map((request) => ({
          requestKey: request.key,
          content: 'The tool failed.',
          failed: true,
        }));
      }
      let notes: readonly string[] = [];
      if (options.notesAfter !== undefined && !isStopped()) {
        try {
          notes = await options.notesAfter(requests, results);
        } catch {
          notes = [];
        }
      }
      const goesOn = !isStopped() && step + 1 < bounds.maxSteps;
      const sentNow = goesOn ? (options.sent?.read() ?? []) : [];
      if (sentNow.length > 0) {
        toGive = [...toGive, ...sentNow];
        talked = true;
        since += sentNow.reduce(
          (sum, { text, images }) => sum + Buffer.byteLength(text) + weightOf(images),
          0,
        );
      }
      await add({
        role: 'user',
        parts: [
          ...results.map((result) => ({ kind: 'tool-result' as const, result })),
          // Each ends with an empty line, as the notes told with a
          // message of the person, so no two run together.
          ...notes.map((text) => ({
            kind: 'text' as const,
            text: `${text}\n\n`,
            note: true as const,
          })),
          ...sentNow.map(({ number, text, images }) => {
            // The person answers one question at a time, in the order of the requests.
            const before = keys.find((key) => number <= (lastSent.get(key) ?? 0));
            return {
              kind: 'text' as const,
              text,
              sent: number,
              ...(before === undefined ? {} : { before }),
              ...(images === undefined ? {} : { images }),
            };
          }),
        ],
      });
      if (isStopped()) {
        return outcome({ kind: 'stopped' });
      }
      // A step the person answered with a question or a wish is a talk with them, and no failure.
      failedSteps = talked || results.some((result) => !result.failed) ? 0 : failedSteps + 1;
      talked = false;
      if (failedSteps >= bounds.maxFailedSteps) {
        return outcome({ kind: 'bound', bound: 'failed-steps' });
      }
    }
  }

  /**
   * Runs the requests of one reply, and gives one result for each, in their
   * order. It never rejects, and every request is answered.
   */
  async function runRequests(
    requests: readonly ToolRequest[],
    step: number,
  ): Promise<readonly ToolResult[]> {
    const ended = new Map<
      string,
      {
        state: InvocationState;
        content: string;
        delivered?: () => void;
        changed?: ChangedFiles | undefined;
      }
    >();
    const answers = new Map<string, { readonly said: string; readonly agreed?: true }>();
    const answeredAt = (request: ToolRequest, after: unknown): void => {
      if (typeof after === 'number') {
        lastSent.set(request.key, after);
      }
    };
    /** The requests that are one change with another, by the key of that one: they end as it does. */
    const asOne = new Map<string, readonly ToolRequest[]>();
    /** The changes that were asked about with one before them, by the key of their request. */
    const ahead = new Map<string, { readonly proposal: Proposal; readonly decision: unknown }>();
    const settle = async (
      request: ToolRequest,
      state: InvocationState,
      content: string,
      summary?: unknown,
      delivered?: unknown,
      output?: unknown,
      changed?: ChangedFiles,
    ): Promise<void> => {
      if (ended.has(request.key)) {
        return;
      }
      // Cut at once, so that a result is never held larger than it may be.
      const kept = bounded(content, bounds.maxResultBytes);
      ended.set(request.key, {
        state,
        content: kept,
        changed,
        // Only a result that is still whole can be told as given whole.
        ...(kept === content && typeof delivered === 'function'
          ? { delivered: delivered as () => void }
          : {}),
      });
      await tell({
        type: 'tool-ended',
        step,
        invocation: { key: request.key, name: request.name, step, state },
        ...(typeof summary === 'string' ? { summary } : {}),
        ...(typeof output === 'string' && output !== '' ? { output } : {}),
      });
      for (const one of asOne.get(request.key) ?? []) {
        await settle(one, state, AS_ONE, 'as one with the step before it');
      }
    };
    const tellStarted = async (request: ValidRequest, tool: Tool): Promise<void> => {
      let target: unknown;
      try {
        target = tool.target?.(request.input);
      } catch {
        // A tool that cannot word its target is run all the same.
      }
      await tell({
        type: 'tool-started',
        step,
        key: request.key,
        name: request.name,
        ...(typeof target === 'string' ? { target } : {}),
      });
    };
    /** `more`: the requests after it that are one change with it. */
    const runOne = async (
      request: ToolRequest,
      tool: Tool,
      more: readonly ValidRequest[] = [],
    ): Promise<void> => {
      if (request.state !== 'valid') {
        return;
      }
      asOne.set(request.key, more);
      try {
        if (isStopped()) {
          await settle(request, 'cancelled', STOPPED_BEFORE);
          return;
        }
        if (!ahead.has(request.key)) {
          await tellStarted(request, tool);
        }
        // Asked again: the stop may have come while that was told.
        if (isStopped()) {
          await settle(request, 'cancelled', STOPPED_BEFORE);
          return;
        }
        // A run that was stopped and has not ended may still be changing
        // something. Nothing that changes anything is started beside it.
        if ((tool.changes || tool.prepare !== undefined) && unsettled.size > 0) {
          await settle(request, 'refused', STILL_RUNNING);
          return;
        }
        if (tool.prepare !== undefined) {
          await runApproved([request, ...more], tool, tool.prepare.bind(tool));
          return;
        }
        if (tool.changes) {
          const refused = await cleared();
          if (refused === 'stopped') {
            await settle(request, 'cancelled', STOPPED_BEFORE);
            return;
          }
          if (refused !== undefined) {
            await settle(request, 'refused', `Not run: ${refused}.`);
            return;
          }
        }
        // Its own signal: the stop of the turn, or its time being over.
        const own = new AbortController();
        const stop = (): void => {
          own.abort();
        };
        signal.addEventListener('abort', stop, { once: true });
        // A stop that came while the change was asked about is not missed.
        if (signal.aborted) {
          own.abort();
        }
        // In an object: it is set from the timer, which the compiler does not follow.
        const time = { over: false };
        const timer = setTimeout(
          () => {
            time.over = true;
            own.abort();
          },
          Math.min(tool.timeoutMs ?? bounds.toolTimeoutMs, MAX_TIMER_MS),
        );
        // Begun in a step of its own, so that a tool that throws at once is
        // a run that failed like any other.
        const running = Promise.resolve().then(() => tool.run(request.input, own.signal));
        // Held from now until it ends, however this turn goes on.
        const held = running.then(
          () => undefined,
          () => undefined,
        );
        unsettled.add(held);
        void held.then(() => unsettled.delete(held));
        try {
          // A tool that ignores its signal must not hold the turn open.
          const got = await orStopped(running, own.signal);
          // Whatever a tool answers once it was stopped is not relied on.
          if (got === 'aborted' || own.signal.aborted) {
            await cutOff(request, time.over);
          } else {
            await settleOutcome(request, got);
          }
        } catch {
          // What a tool throws is not passed on: it may hold anything.
          if (own.signal.aborted) {
            await cutOff(request, time.over);
          } else {
            await settle(request, 'failed', 'The tool failed.');
          }
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
        }
      } catch {
        // When anything above throws, the request still gets its answer.
        for (const one of [request, ...more]) {
          await settle(one, 'failed', 'The tool failed.');
        }
      }
    };

    /**
     * Asks whether a change may go ahead now. Gives the reason when it may
     * not, and 'stopped' when the turn was stopped while it was asked.
     */
    const cleared = async (): Promise<string | undefined> => {
      if (options.beforeChange === undefined) {
        return undefined;
      }
      const ask = options.beforeChange;
      // In an object: a reason may be any text, also the word for a stop.
      let answer: { said: unknown } | 'aborted';
      try {
        answer = await orStopped(
          Promise.resolve()
            .then(ask)
            .then((said: unknown) => ({ said })),
          signal,
        );
      } catch {
        return NOT_CLEARED;
      }
      if (answer === 'aborted' || isStopped()) {
        return 'stopped';
      }
      if (answer.said === undefined) {
        return undefined;
      }
      return typeof answer.said === 'string' && answer.said !== '' ? answer.said : NOT_CLEARED;
    };

    /**
     * Work of a tool within the time a tool has. `stoppable` work is left
     * behind when the turn is stopped; other work is waited for, and only
     * its time ends the wait. Whatever is left behind is held as unsettled.
     */
    const within = async <T>(
      tool: Tool,
      stoppable: boolean,
      work: (own: AbortSignal) => Promise<T>,
    ): Promise<{ got: T } | 'stopped' | 'late' | 'threw'> => {
      const own = new AbortController();
      const stop = (): void => {
        own.abort();
      };
      if (stoppable) {
        signal.addEventListener('abort', stop, { once: true });
      }
      const time = { over: false };
      const timer = setTimeout(
        () => {
          time.over = true;
          own.abort();
        },
        Math.min(tool.timeoutMs ?? bounds.toolTimeoutMs, MAX_TIMER_MS),
      );
      const running = Promise.resolve().then(() => work(own.signal));
      const held = running.then(
        () => undefined,
        () => undefined,
      );
      unsettled.add(held);
      void held.then(() => unsettled.delete(held));
      try {
        const got = await orStopped(running, own.signal);
        if (got === 'aborted' || own.signal.aborted) {
          return time.over ? 'late' : 'stopped';
        }
        return { got };
      } catch {
        return own.signal.aborted ? (time.over ? 'late' : 'stopped') : 'threw';
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    };
    /** Ends a run that was cut off. That its time was over is said, since nobody stopped it. */
    const cutOff = (request: ToolRequest, late: boolean): Promise<void> =>
      late
        ? settle(request, 'interrupted', TIMED_OUT, 'took too long')
        : settle(request, 'interrupted', STOPPED_DURING);
    const settleOutcome = (request: ToolRequest, got: ToolOutcome, before = ''): Promise<void> =>
      settle(
        request,
        got.failed === true ? 'failed' : 'succeeded',
        // A tool is code like any other, and may answer with what is no text.
        `${before}${typeof got.content === 'string' ? got.content : 'The tool gave no text.'}`,
        got.summary,
        got.delivered,
        got.output,
        got.changed,
      );
    /**
     * Why no further change of this step is made: the person said something
     * the model has not heard. In an object: it is set from a function.
     */
    const answered: { first?: string } = {};
    /** Leaves a command undone while a message of the person waits to be read. */
    const hold = async (request: ToolRequest, agreed = ''): Promise<void> => {
      answered.first = HELD_FIRST;
      talked = true;
      await settle(request, 'refused', `${agreed}${HELD}`, 'your message comes first');
    };
    /**
     * A change the person approves first: worked out, shown, and made only
     * after their yes. Every way out before the change is begun leaves
     * nothing changed, and says so.
     */
    const runApproved = async (
      [first, ...more]: readonly [ValidRequest, ...ValidRequest[]],
      tool: Tool,
      prepare: NonNullable<Tool['prepare']>,
    ): Promise<void> => {
      const known = ahead.get(first.key);
      if (known !== undefined) {
        await carryOut(first, tool, known.proposal, known.decision);
        return;
      }
      let request = first;
      // Working it out changes nothing, so it can be left behind at a stop.
      const prepared = await within(tool, true, (own) =>
        prepare(
          first.input,
          own,
          more.map(({ input }) => input),
        ),
      );
      if (prepared === 'stopped') {
        await settle(request, 'cancelled', NOT_APPLIED_STOPPED);
        return;
      }
      if (prepared === 'late') {
        await settle(request, 'failed', NOT_PREPARED_IN_TIME);
        return;
      }
      if (prepared === 'threw') {
        await settle(request, 'failed', 'The tool failed. Nothing was changed.');
        return;
      }
      // A tool is code like any other, and may answer with anything.
      const given: unknown = prepared.got;
      if (typeof given !== 'object' || given === null) {
        await settle(request, 'failed', 'The tool failed. Nothing was changed.');
        return;
      }
      if (!Object.hasOwn(given, 'apply')) {
        // No proposal: the tool says why, as any tool says what it did.
        await settleOutcome(request, given as ToolOutcome);
        return;
      }
      const proposal = given as Proposal;
      if (typeof proposal.apply !== 'function') {
        await settle(request, 'failed', 'The tool failed. Nothing was changed.');
        return;
      }
      const { leftOut } = proposal;
      if (leftOut !== undefined && leftOut.size > 0) {
        const all = [first, ...more];
        const [asked, ...others] = all.filter((_, at) => !leftOut.has(at));
        asOne.delete(first.key);
        for (const [at, wrong] of leftOut) {
          const one = all[at];
          if (one !== undefined) {
            if (one !== first) {
              // The first one has begun already.
              await tellStarted(one, tool);
            }
            await settleOutcome(one, { ...wrong, failed: true });
          }
        }
        if (asked === undefined) {
          return;
        }
        // The question is that of the first one that fits.
        request = asked;
        asOne.set(request.key, others);
        if (request !== first) {
          await tellStarted(request, tool);
        }
      }
      if (options.approve === undefined) {
        await settle(request, 'refused', NOBODY_TO_ASK);
        return;
      }
      if (isHeld(proposal)) {
        await hold(request);
        return;
      }
      const others =
        request === first && tool.askedTogether?.(proposal.ask) === true
          ? await workedOutAfter(more.at(-1) ?? first, tool.target?.(first.input))
          : [];
      // The person takes the time they take: this wait has no limit but the stop.
      const approve = options.approve;
      const asking = ({ key, name }: ValidRequest, { ask }: Proposal): ApprovalRequest => ({
        key,
        name,
        step,
        ask,
        heard: (said, after) => {
          answers.set(request.key, { said });
          answeredAt(request, after);
        },
      });
      let decided: ApprovalDecision | readonly ApprovalDecision[] | 'aborted';
      try {
        decided = await orStopped(
          Promise.resolve().then(() =>
            approve(
              asking(request, proposal),
              signal,
              others.map((other) => asking(other.request, other.proposal)),
            ),
          ),
          signal,
        );
      } catch {
        await settle(request, 'refused', NOT_ASKED, 'not asked');
        return;
      }
      const decisions: readonly unknown[] = [decided].flat();
      others.forEach((other, at) => {
        ahead.set(other.request.key, { proposal: other.proposal, decision: decisions[at + 1] });
      });
      await carryOut(request, tool, proposal, decisions[0]);
    };

    /** A command waits while a message of the person does: it may be about it. */
    const isCommand = ({ ask }: Proposal): boolean =>
      (ask as { kind?: unknown } | undefined)?.kind === 'command';
    const isHeld = (proposal: Proposal): boolean =>
      isCommand(proposal) && options.sent?.waiting === true;

    /**
     * The changes of other files right after a request that can be asked about
     * with it, each worked out. One that could not be is left for its turn,
     * and says then why.
     */
    const workedOutAfter = async (
      last: ValidRequest,
      file: string | undefined,
    ): Promise<readonly { readonly request: ValidRequest; readonly proposal: Proposal }[]> => {
      const found: { request: ValidRequest; proposal: Proposal }[] = [];
      const files = new Set([file]);
      let at = requests.indexOf(last) + 1;
      while (at < Math.min(requests.length, MAX_TOOL_REQUESTS)) {
        const request = requests[at];
        const tool = tools.find(({ definition }) => definition.name === request?.name);
        if (
          request?.state !== 'valid' ||
          tool?.prepare === undefined ||
          tool.askedTogether === undefined ||
          wrongWith(tool, request) !== undefined ||
          files.has(tool.target?.(request.input))
        ) {
          break;
        }
        const more = joinedAfter(at, request, tool);
        const prepare = tool.prepare.bind(tool);
        const prepared = await within(tool, true, (own) =>
          prepare(
            request.input,
            own,
            more.map(({ input }) => input),
          ),
        );
        if (typeof prepared === 'string') {
          break;
        }
        const proposal = prepared.got as Partial<Proposal> | null;
        if (typeof proposal?.apply === 'function') {
          if (!tool.askedTogether(proposal.ask)) {
            break;
          }
          await tellStarted(request, tool);
          found.push({ request, proposal: proposal as Proposal });
        }
        files.add(tool.target?.(request.input));
        at += 1 + more.length;
      }
      return found;
    };

    /** Does what the person decided about a change or a command that was worked out. */
    const carryOut = async (
      request: ValidRequest,
      tool: Tool,
      proposal: Proposal,
      decision: unknown,
    ): Promise<void> => {
      // The stop is what is asked, and not what came back: an answer and a
      // stop can come together, and then the stop counts.
      if (isStopped()) {
        const heard = answers.get(request.key)?.said;
        await settle(
          request,
          'cancelled',
          heard === undefined
            ? NOT_APPLIED_STOPPED
            : `${NOT_APPLIED_STOPPED} The person said: ${JSON.stringify(heard)}`,
        );
        return;
      }
      // Only exactly true is a yes.
      const answer = decision as
        | {
            accept?: unknown;
            why?: unknown;
            said?: unknown;
            meant?: unknown;
            held?: unknown;
            unanswered?: unknown;
            after?: unknown;
          }
        | undefined;
      answeredAt(request, answer?.after);
      if (answer?.held === true) {
        await hold(request);
        return;
      }
      if (answer?.unanswered === true) {
        answered.first = ANSWERED_FIRST;
        talked = true;
        await settle(request, 'refused', UNANSWERED, 'not yet');
        return;
      }
      if (typeof answer?.said === 'string' && answer.said.trim() !== '') {
        answers.set(request.key, {
          said: answer.said,
          ...(answer.accept === true ? { agreed: true } : {}),
        });
      }
      if (answer?.accept !== true) {
        const why = typeof answer?.why === 'string' && answer.why !== '' ? answer.why : undefined;
        // In quotes, so that the model can tell the person's words from these.
        const said =
          typeof answer?.said === 'string' && answer.said.trim() !== ''
            ? ` The person said: ${JSON.stringify(answer.said)}`
            : '';
        const meant = answer?.meant;
        if (said !== '' && (meant === 'no' || meant === 'other' || meant === 'unread')) {
          answered.first = ANSWERED_FIRST;
          talked ||= meant !== 'no';
          const [short, then] =
            meant === 'no'
              ? ['refused', SAID_NO]
              : ['not yet', meant === 'other' ? SAID_OTHER : SAID_UNREAD];
          const not = `${isCommand(proposal) ? 'Not run' : 'Not applied'}${meant === 'no' ? '' : ' yet'}`;
          await settle(request, 'refused', `${not}.${said}. ${then}`, short);
          return;
        }
        await settle(
          request,
          'refused',
          why === undefined
            ? `${PERSON_REFUSED}${said}`
            : `Not applied: ${why}. Nothing was changed.${said}`,
          why ?? 'refused',
        );
        return;
      }
      const refused = await cleared();
      if (refused === 'stopped') {
        await settle(request, 'cancelled', NOT_APPLIED_STOPPED);
        return;
      }
      if (refused !== undefined) {
        await settle(request, 'refused', `Not applied: ${refused}. Nothing was changed.`);
        return;
      }
      // What they agreed with goes to the model too: it may hold more than a yes.
      const agreed =
        typeof answer.said === 'string' ? `The person said: ${JSON.stringify(answer.said)}\n` : '';
      // From here it is not left behind: a stop waits for what really happened.
      const apply = proposal.apply.bind(proposal);
      const begun = { yes: false, over: false, held: false };
      const mayBegin = (): boolean => {
        begun.held ||= isHeld(proposal);
        return !begun.held;
      };
      // Told without waiting: the work goes on while the person is told.
      const progress = (output: string): void => {
        if (!begun.over && typeof output === 'string') {
          void tell({ type: 'tool-output', step, key: request.key, name: request.name, output });
        }
      };
      // What it answers is taken as anything: a tool is code like any other.
      const applied = await within(tool, false, (): Promise<unknown> => {
        // Asked a last time, in the very step in which it begins.
        if (isStopped() || !mayBegin()) {
          return Promise.resolve(undefined);
        }
        begun.yes = true;
        return apply(signal, progress, mayBegin);
      });
      begun.over = true;
      if (begun.held) {
        await hold(request, agreed);
      } else if (!begun.yes) {
        await settle(request, 'cancelled', NOT_APPLIED_STOPPED);
      } else if (applied === 'late' || applied === 'stopped') {
        await settle(request, 'interrupted', `${agreed}${TIMED_OUT}`);
      } else if (applied === 'threw' || typeof applied.got !== 'object' || applied.got === null) {
        // It began, so nothing is said about it that is not known.
        await settle(request, 'failed', `${agreed}${BROKE_APPLYING}`);
      } else {
        await settleOutcome(request, applied.got as ToolOutcome, agreed);
      }
    };

    /** What is wrong with an input, or nothing. */
    const wrongWith = (tool: Tool, { input }: ValidRequest): string | undefined => {
      try {
        const wrong: unknown = tool.check?.(input);
        return wrong === undefined || typeof wrong === 'string'
          ? wrong
          : 'its input could not be checked';
      } catch {
        return 'its input could not be checked';
      }
    };
    /** The requests right after this one that are one change with it. */
    const joinedAfter = (
      at: number,
      request: ValidRequest,
      tool: Tool,
    ): readonly ValidRequest[] => {
      const joined: ValidRequest[] = [];
      for (const next of requests.slice(at + 1, MAX_TOOL_REQUESTS)) {
        if (
          next.name !== request.name ||
          next.state !== 'valid' ||
          wrongWith(tool, next) !== undefined ||
          tool.joins?.(request.input, next.input) !== true
        ) {
          break;
        }
        joined.push(next);
      }
      return joined;
    };

    const problem = toolRequestsProblem(requests);
    // Runs of tools that change nothing are taken together, a few at once.
    // A tool that changes something waits for all before it, and runs alone.
    let batch: Promise<void>[] = [];
    const drain = async (): Promise<void> => {
      await Promise.all(batch);
      batch = [];
    };
    for (const [at, request] of requests.entries()) {
      const tool = tools.find((candidate) => candidate.definition.name === request.name);
      if (problem !== undefined) {
        await settle(request, 'refused', `Not run: ${problem}.`);
      } else if (at >= MAX_TOOL_REQUESTS) {
        // The ones before it are run, and the turn goes on.
        await settle(request, 'refused', `Not run: ${TOO_MANY_TOOL_REQUESTS}.`, 'asked for again');
      } else if (request.state !== 'valid') {
        await settle(request, 'refused', `Not run: ${request.problem}.`);
      } else if (tool === undefined) {
        await settle(request, 'refused', `Not run: there is no tool named ${request.name}.`);
      } else {
        const wrong = wrongWith(tool, request);
        if (ended.has(request.key)) {
          // It ended with the one before it, as one change.
          continue;
        }
        if (wrong !== undefined) {
          await settle(request, 'refused', `Not run: ${wrong}.`);
        } else if (tool.changes || tool.prepare !== undefined) {
          await drain();
          // The model asked for this before it heard the person.
          await (answered.first === undefined
            ? runOne(request, tool, joinedAfter(at, request, tool))
            : settle(request, 'refused', answered.first));
        } else {
          if (batch.length >= bounds.maxParallel) {
            await drain();
          }
          batch.push(runOne(request, tool));
        }
      }
    }
    await drain();

    // The results of one step together have a size of their own, and no
    // more goes in than the model has room for after its last reply.
    const room =
      options.contextTokens === undefined || counted === undefined
        ? Number.POSITIVE_INFINITY
        : (options.contextTokens -
            counted.inputTokens -
            counted.outputTokens -
            bounds.replyReserveTokens) *
            BYTES_PER_TOKEN -
          CUT_NOTE_BYTES;
    let left = Math.max(0, Math.min(bounds.maxStepResultBytes, room));
    let waiting = requests.length;
    return requests.map((request) => {
      const { state, content, delivered, changed } = ended.get(request.key) ?? {
        state: 'cancelled' as const,
        content: STOPPED_BEFORE,
      };
      invocations.push({ key: request.key, name: request.name, step, state });
      // A result that does not fit whole is cut. Where next to nothing is
      // left, a result of a tool that ran is named and left out, and any
      // other keeps a short form of its reason. The least that each later
      // request keeps is set aside first, so that an early result does not
      // take what a later one needs to say anything at all.
      waiting -= 1;
      const mine = Math.max(MIN_RESULT_BYTES, left - waiting * MIN_RESULT_BYTES);
      let given = content;
      if (Buffer.byteLength(content) > mine) {
        given =
          mine >= 1024
            ? bounded(content, mine)
            : state === 'succeeded'
              ? NO_ROOM
              : bounded(content, MIN_RESULT_BYTES);
      }
      const taken = Buffer.byteLength(given);
      left = Math.max(0, left - taken);
      since += taken;
      // Told only now, after the last cut: what a tool notes as shown is
      // what goes to the model, and a note that fails changes nothing here.
      if (state === 'succeeded' && given === content && delivered !== undefined) {
        try {
          delivered();
        } catch {
          // The result is given all the same.
        }
      }
      const answer = answers.get(request.key);
      return {
        requestKey: request.key,
        content: given,
        failed: state !== 'succeeded',
        // A stop takes back what they agreed to.
        ...(answer !== undefined && state === 'cancelled'
          ? { said: answer.said, stopped: true as const }
          : answer),
        ...(changed === undefined ? {} : { changed }),
      };
    });
  }
}
