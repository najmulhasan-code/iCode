// The history as the Messages API takes it, and the parts a reply is kept as.
import type Anthropic from '@anthropic-ai/sdk';
import { type WrittenCall, toolIds, writtenRequest } from './anthropicToolCalls.js';
import { type Piece, imagePieces, onlyText, piecesOf } from '../images/pieces.js';
import { type ChatMessage, type MessagePart, type ModelRequest, sourceOf } from './model.js';
import type { ToolDefinition } from '../tools/tools.js';

/** The name this adapter puts on the provider blocks it keeps. */
export const ADAPTER = 'anthropic';

/**
 * The parts of a reply, in order, each block kept exactly as received with the
 * model that wrote it. Two kinds of block could never be sent back, so they
 * are not kept: a thinking block without its signature, which was cut off
 * before it was finished, and a text block with nothing but white space,
 * which the API rejects in a request.
 */
export function toParts(
  blocks: readonly Anthropic.Beta.BetaContentBlock[],
  endpoint: string,
  writer: ReadonlyMap<number, string>,
  calls: ReadonlyMap<number, WrittenCall> = new Map(),
  offered: readonly ToolDefinition[] = [],
): MessagePart[] {
  const parts: MessagePart[] = [];
  // After a switch to another model, what the first model asked for is not
  // acted on: only the requests after the last switch are requests.
  const lastSwitch = blocks.findLastIndex((block) => block.type === 'fallback');
  blocks.forEach((block, index) => {
    if (block.type === 'thinking' && block.signature === '') {
      return;
    }
    if (block.type === 'text' && block.text.trim() === '') {
      return;
    }
    const source = { adapter: ADAPTER, endpoint, model: writer.get(index), block };
    const call = calls.get(index);
    if (block.type === 'tool_use' && call !== undefined && index > lastSwitch) {
      parts.push({ kind: 'tool-request', request: writtenRequest(call, offered), source });
      return;
    }
    parts.push(
      block.type === 'text'
        ? { kind: 'text', text: block.text, source }
        : { kind: 'provider', source },
    );
  });
  return parts;
}

function toBlock(
  piece: Piece,
): Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam {
  return 'text' in piece
    ? { type: 'text', text: piece.text }
    : {
        type: 'image',
        source: { type: 'base64', media_type: piece.image.type, data: piece.image.data },
      };
}

/**
 * The history as the Messages API takes it. A user message is its text, or its
 * images and its text in order. A
 * reply is its kept blocks, unchanged, when they came from this adapter at
 * this address; text from anywhere else goes as plain text, and other
 * providers' blocks are left out.
 */
export function toAnthropicMessages(
  messages: readonly ChatMessage[],
  endpoint: string,
  imageData?: ModelRequest['imageData'],
): Anthropic.Beta.BetaMessageParam[] {
  /** The id each tool request has in this request, by its key. */
  const ids = new Map<string, string>();
  const made = toolIds();
  const own = new Set<string>();
  return messages.map((message) => {
    if (message.role === 'user') {
      const results = message.parts.flatMap((part) =>
        part.kind === 'tool-result' ? [part.result] : [],
      );
      const pieces = piecesOf(message.parts, imageData);
      if (results.length === 0) {
        return { role: 'user', content: onlyText(pieces) ?? pieces.map(toBlock) };
      }
      // The results first, each naming its request, and then what the
      // person wrote, as the API asks.
      return {
        role: 'user',
        content: [
          ...results.map((result) => ({
            type: 'tool_result' as const,
            tool_use_id: ids.get(result.requestKey) ?? '',
            content:
              result.images === undefined
                ? result.content
                : [{ text: result.content }, ...imagePieces(result.images, imageData)].map(toBlock),
            ...(result.failed ? { is_error: true } : {}),
          })),
          ...(onlyText(pieces) === '' ? [] : pieces.map(toBlock)),
        ],
      };
    }
    const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const part of message.parts) {
      const source = sourceOf(part);
      const mine = source?.adapter === ADAPTER && source.endpoint === endpoint;
      if (part.kind === 'tool-request') {
        const id = mine ? (source.block as Anthropic.Beta.BetaToolUseBlock).id : made(part.request);
        // A block of this API goes back unchanged, so its id cannot be
        // altered. Two with one id cannot both be answered, and are refused.
        if (mine) {
          if (own.has(id)) {
            throw new Error('the conversation cannot be sent: two tool requests have one id');
          }
          own.add(id);
        }
        ids.set(part.request.key, id);
        blocks.push(
          mine
            ? (source.block as Anthropic.Beta.BetaContentBlockParam)
            : {
                type: 'tool_use',
                id,
                name: part.request.name,
                // What another provider's model wrote badly has no input
                // this API would take. Its result says what was wrong.
                input: part.request.state === 'valid' ? part.request.input : {},
              },
        );
      } else if (mine) {
        blocks.push(source.block as Anthropic.Beta.BetaContentBlockParam);
      } else if (part.kind === 'text') {
        blocks.push({ type: 'text', text: part.text });
      }
    }
    return { role: 'assistant', content: echoAfterFallback(blocks) };
  });
}

/** Block kinds that go back from before a fallback marker. */
const KEPT_BEFORE_FALLBACK = new Set(['text', 'fallback']);

/** The results of server tool calls that this code knows. */
const SERVER_TOOL_RESULTS = new Set([
  'web_search_tool_result',
  'web_fetch_tool_result',
  'advisor_tool_result',
  'code_execution_tool_result',
  'bash_code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
]);

/**
 * Applies the provider's rule for sending back a reply in which another model
 * took over: before the last fallback marker, only text, the markers, and
 * server tool calls with their results go back; thinking, tool calls,
 * connector text, unpaired server tool calls and unknown kinds are left out.
 * The marker stays where it was. Everything after it goes back unchanged.
 * This shapes what is sent each time, the same way, and never the history.
 */
export function echoAfterFallback(
  blocks: readonly Anthropic.Beta.BetaContentBlockParam[],
): Anthropic.Beta.BetaContentBlockParam[] {
  const boundary = blocks.map((block) => block.type).lastIndexOf('fallback');
  if (boundary === -1) {
    return [...blocks];
  }
  const head = blocks.slice(0, boundary);
  const called = new Set<string>();
  const answered = new Set<string>();
  for (const block of head) {
    if (block.type === 'server_tool_use') {
      called.add(block.id);
    } else if (SERVER_TOOL_RESULTS.has(block.type) && 'tool_use_id' in block) {
      answered.add(block.tool_use_id);
    }
  }
  const before = head.filter((block) => {
    if (KEPT_BEFORE_FALLBACK.has(block.type)) {
      return true;
    }
    if (block.type === 'server_tool_use') {
      return answered.has(block.id);
    }
    return (
      SERVER_TOOL_RESULTS.has(block.type) && 'tool_use_id' in block && called.has(block.tool_use_id)
    );
  });
  return [...before, ...blocks.slice(boundary)];
}
