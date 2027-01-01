// Tool requests in the formats of OpenAI: as they arrive piece by piece,
// and the ids they are sent with.
import { createHash } from 'node:crypto';
import type { InputWatch } from './toolInputProgress.js';
import {
  MAX_TOOL_INPUT_BYTES,
  type ToolDefinition,
  type ToolRequest,
  completedToolRequest,
  incompleteToolRequest,
} from '../tools/tools.js';

/** A tool request as it arrives, piece by piece. */
export interface WrittenCall {
  readonly key: string;
  providerId?: string | undefined;
  name: string;
  rawInput: string;
  /** The bytes of the whole input, also where it is longer than is kept. */
  bytes: number;
  /** Whether its start was told. */
  started: boolean;
  /** Says when its growing input has something new to tell, once its start was told. */
  watch?: InputWatch;
}

/** One piece of a tool request, as far as a server sent it in a usable form. */
interface CallPiece {
  readonly index: number;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: string;
  /** Data the server adds to the call, such as a signature of the model's thinking. */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** The pieces of tool requests in one chunk. Anything of another shape is passed over. */
export function pieces(value: unknown): CallPiece[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const found: CallPiece[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const {
      index,
      id,
      extra_content: extra,
    } = entry as {
      index?: unknown;
      id?: unknown;
      extra_content?: unknown;
    };
    const call = (entry as { function?: unknown }).function;
    const { name, arguments: input } = (typeof call === 'object' && call !== null ? call : {}) as {
      name?: unknown;
      arguments?: unknown;
    };
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
      continue;
    }
    found.push({
      index,
      ...(typeof id === 'string' && id !== '' ? { id } : {}),
      ...(typeof name === 'string' && name !== '' ? { name } : {}),
      ...(typeof input === 'string' ? { arguments: input } : {}),
      ...(typeof extra === 'object' && extra !== null && !Array.isArray(extra)
        ? { extra: extra as Record<string, unknown> }
        : {}),
    });
  }
  return found;
}

/** A tool request as far as it was written. */
export function writtenRequest(
  call: WrittenCall,
  whole: boolean,
  offered: readonly ToolDefinition[],
): ToolRequest {
  const base = {
    key: call.key,
    ...(call.providerId === undefined ? {} : { providerId: call.providerId }),
    name: call.name,
    rawInput: call.rawInput,
  };
  if (!whole) {
    return incompleteToolRequest(base);
  }
  if (call.bytes > MAX_TOOL_INPUT_BYTES) {
    return { ...base, state: 'invalid', problem: 'the input is larger than a tool input may be' };
  }
  return completedToolRequest(base, offered);
}

/** The most characters a tool name may have, and the most an id of a provider is kept with. */
export const MAX_NAME_LENGTH = 64;
export const MAX_ID_LENGTH = 256;

/** What servers of this format take as the id of a tool request. */
const TOOL_ID = /^[A-Za-z0-9_-]{1,40}$/;

/** What a failure of a tool begins with. This format has no way of its own to mark one. */
export const TOOL_FAILURE_MARK = 'ERROR: ';

/**
 * The ids the tool requests of one conversation are sent with: `idOf` gives
 * a request its id, and `ids` holds them by the key of the request. A
 * request keeps the id its provider gave it when that has the form these
 * servers take and no other request of the conversation has it; otherwise
 * it gets one made from a digest of its key.
 */
export function toolCallIds(): {
  readonly ids: ReadonlyMap<string, string>;
  readonly idOf: (request: ToolRequest) => string;
} {
  const ids = new Map<string, string>();
  const used = new Set<string>();
  const idOf = (request: ToolRequest): string => {
    const own = request.providerId;
    let id = own !== undefined && TOOL_ID.test(own) && !used.has(own) ? own : undefined;
    // Made from a digest of the key, which two different keys do not share.
    for (let attempt = 0; id === undefined; attempt += 1) {
      const made = `call_${createHash('sha256')
        .update(`${String(attempt)}\n${request.key}`)
        .digest('hex')
        .slice(0, 32)}`;
      id = used.has(made) ? undefined : made;
    }
    used.add(id);
    ids.set(request.key, id);
    return id;
  };
  return { ids, idOf };
}
