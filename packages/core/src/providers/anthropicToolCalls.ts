// Tool requests in the format of Anthropic: as they arrive piece by piece,
// and the ids they are sent with.
import { createHash } from 'node:crypto';
import type { InputWatch } from './toolInputProgress.js';
import {
  type ToolDefinition,
  type ToolRequest,
  completedToolRequest,
  incompleteToolRequest,
} from '../tools/tools.js';

/** A tool request as it arrives, piece by piece. */
export interface WrittenCall {
  readonly key: string;
  readonly providerId: string;
  readonly name: string;
  rawInput: string;
  /** Whether the model finished writing it. */
  whole: boolean;
  /** Says when its growing input has something new to tell. */
  readonly watch: InputWatch;
}

/** A tool request as far as it was written. */
export function writtenRequest(call: WrittenCall, offered: readonly ToolDefinition[]): ToolRequest {
  const { key, providerId, name, rawInput } = call;
  if (!call.whole) {
    return incompleteToolRequest({ key, providerId, name, rawInput });
  }
  return completedToolRequest({ key, providerId, name, rawInput }, offered);
}

/** What the API takes as the id of a tool request. */
const TOOL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Gives every tool request of a conversation an id of its own towards this
 * API. A request keeps the id its provider gave it when that has the form
 * this API takes and no other request has it. Otherwise it gets one made
 * from a digest of its key, which two different keys do not share.
 */
export function toolIds(): (request: ToolRequest) => string {
  const used = new Set<string>();
  return (request) => {
    const own = request.providerId;
    let id = own !== undefined && TOOL_ID.test(own) && !used.has(own) ? own : undefined;
    for (let attempt = 0; id === undefined; attempt += 1) {
      const made = `icode_${createHash('sha256')
        .update(`${String(attempt)}\n${request.key}`)
        .digest('hex')
        .slice(0, 32)}`;
      id = used.has(made) ? undefined : made;
    }
    used.add(id);
    return id;
  };
}
