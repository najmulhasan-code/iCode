import type {
  Effort,
  MessagePart,
  Model,
  ModelEvent,
  ModelRequest,
  ModelStopReason,
  ModelUsage,
} from '../providers/model.js';
import {
  type ToolDefinition,
  type ToolRequest,
  completedToolRequest,
  incompleteToolRequest,
} from '../tools/tools.js';

/** One thing a scripted reply holds, in order. */
export type ScriptedStep =
  | { readonly text: string }
  | {
      /** The tool the model asks for. */
      readonly tool: string;
      /** Its input: a value written as JSON, or the exact text the model writes. */
      readonly input?: unknown;
      readonly raw?: string;
      /** What the growing input tells before the request is written whole, in order. */
      readonly told?: readonly {
        readonly target?: string;
        readonly lines?: number;
        readonly tail?: string;
      }[];
      /** The reply ends while this input is being written. */
      readonly cut?: true;
    };

export interface ScriptedReply {
  readonly steps: readonly ScriptedStep[];
  /** How the reply ends. By default it waits for tools when it asked for any, and ends otherwise. */
  readonly end?: ModelStopReason;
  /** The reply fails with this in place of ending. */
  readonly fail?: Error;
  /** The counts the reply reports. */
  readonly usage?: ModelUsage;
}

/** What a scripted model was asked, one entry per request. */
export interface ScriptedAsk {
  readonly messages: ModelRequest['messages'];
  readonly tools: readonly ToolDefinition[];
  readonly system?: string;
  readonly effort?: Effort;
  readonly effortIsOwn?: true;
  readonly reply?: string;
}

/**
 * A stand-in model that gives one scripted reply per request, in order, and
 * notes what it was asked. A reply may hold text and tool requests, so the
 * loop that runs tools can be tested without a provider.
 */
export function createScriptedModel(
  replies: readonly ScriptedReply[],
): Model & { readonly asked: ScriptedAsk[] } {
  const asked: ScriptedAsk[] = [];
  return {
    asked,
    async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
      const number = asked.length;
      const tools = request.tools ?? [];
      // A copy of what was asked, so that nothing done later changes it.
      asked.push(
        structuredClone({
          messages: request.messages,
          tools,
          ...(request.system === undefined ? {} : { system: request.system }),
          ...(request.effort === undefined ? {} : { effort: request.effort }),
          ...(request.effortIsOwn === undefined ? {} : { effortIsOwn: request.effortIsOwn }),
          ...(request.reply === undefined ? {} : { reply: request.reply }),
        }),
      );
      const reply = replies[number];
      if (reply === undefined) {
        throw new Error(`the script holds no reply number ${String(number + 1)}`);
      }
      const parts: MessagePart[] = [];
      let waiting = false;
      for (const [index, step] of reply.steps.entries()) {
        await Promise.resolve();
        if (request.signal.aborted) {
          return;
        }
        if ('text' in step) {
          parts.push({ kind: 'text', text: step.text });
          yield { type: 'text', text: step.text };
          continue;
        }
        const call = {
          key: `r${String(number)}-${String(index)}`,
          providerId: `call_${String(number)}_${String(index)}`,
          name: step.tool,
          rawInput: step.raw ?? JSON.stringify(step.input ?? {}),
        };
        yield { type: 'tool', key: call.key, step: 'start', name: call.name };
        for (const progress of step.told ?? []) {
          yield { type: 'tool', key: call.key, step: 'input', name: call.name, ...progress };
        }
        const made: ToolRequest =
          step.cut === true ? incompleteToolRequest(call) : completedToolRequest(call, tools);
        parts.push({ kind: 'tool-request', request: made });
        yield { type: 'tool', key: call.key, step: 'end', state: made.state };
        waiting ||= step.cut !== true;
      }
      if (reply.fail !== undefined) {
        throw reply.fail;
      }
      yield {
        type: 'end',
        reason: reply.end ?? (waiting ? 'tool_use' : 'end'),
        parts,
        ...(reply.usage === undefined ? {} : { usage: reply.usage }),
      };
    },
  };
}
