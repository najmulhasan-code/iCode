import {
  CHAT_DELTA_METHOD,
  CHAT_REDRAWN_METHOD,
  CHAT_THINKING_METHOD,
  CHAT_TOOL_METHOD,
  type ChatDeltaParams,
  type ChatRedrawnParams,
  type ChatThinkingParams,
  type ChatToolParams,
  MAX_LIVE_OUTPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  MAX_TOOL_WORDS,
  MAX_WRITING_TAIL_CHARS,
  type RequestMessage,
  type RequestTiming,
} from '@icode/protocol';
import type { Redrawn, ToolFact } from '../chats/sessionRecords.js';
import type { Connection } from '../connection.js';
import type { LoopEvent } from './agentLoop.js';
import { isCount } from '../providers/model.js';
import { oneLine } from '../tools/oneLine.js';
import { isToolName } from '../tools/tools.js';

/**
 * Words about a tool step as they are told to a client: on one line, and no
 * longer than they may be.
 */
function toolWords(text: string | undefined): string | undefined {
  return text === undefined ? undefined : oneLine(text, MAX_TOOL_WORDS);
}

/** Thinking blocks of later steps are numbered after those of earlier ones. */
const BLOCKS_PER_STEP = 4096;

/**
 * Tells the client how a turn goes while it runs: what the model writes and
 * thinks, and the steps of its tools. Keeps what was told, for the saved chat
 * and for the answer to the turn.
 */
export function turnProgress(
  request: Pick<RequestMessage, 'id'>,
  { send }: Pick<Connection, 'send'>,
  {
    cancelled,
    elapsed,
    waitedMs,
    log,
  }: {
    /** Resolves when the turn is stopped. Nothing is waited for after that. */
    readonly cancelled: Promise<'aborted'>;
    /** Milliseconds on a clock that only moves forward. */
    readonly elapsed: () => number;
    /** How long the message waited before the turn began. */
    readonly waitedMs: number;
    readonly log: (text: string) => void;
  },
) {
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
  /** The text the model wrote in its last reply so far, and the reply it belongs to. */
  let written = { step: -1, text: '' };
  /** What the person was shown of each tool request, for the step of its results. */
  const facts = new Map<string, ToolFact>();
  const targets = new Map<string, string>();
  let rerouted = false;
  /** The model that wrote the reply in place of the one asked for, when the provider named it. */
  let stoodIn: string | undefined;
  let leftOut = false;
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
      await Promise.race([send({ jsonrpc: '2.0', method: CHAT_DELTA_METHOD, params }), cancelled]);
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
  /** The thinking of the reply under way. */
  const thinkingOfReply = () =>
    [...blocks.entries()]
      .filter(([number]) => Math.floor(number / BLOCKS_PER_STEP) === written.step)
      .map(([, block]) => ({
        summary: block.summary,
        elapsedMs: block.elapsedMs ?? since(block.from),
      }));
  /** The drawings that the reply which just ended corrected. Those of the next one are counted anew. */
  const takeRedrawn = (): Redrawn[] => {
    const corrected = redrawn;
    redrawn = [];
    return corrected;
  };

  return {
    onEvent,
    callOf,
    facts,
    targets,
    timing,
    thinkingOfReply,
    takeRedrawn,
    /** The text of the last reply so far. */
    get text() {
      return written.text;
    },
    get rerouted() {
      return rerouted;
    },
    get stoodIn() {
      return stoodIn;
    },
  };
}

export type TurnProgress = ReturnType<typeof turnProgress>;
