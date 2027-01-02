// The history as Chat Completions takes it, and the reasoning of a reply that goes back with it.
import type OpenAI from 'openai';
import { createHmac, randomBytes } from 'node:crypto';
import { type Piece, imagePieces, onlyText, piecesOf } from '../images/pieces.js';
import { ModelError, type ModelRequest, messageText } from './model.js';
import { TOOL_FAILURE_MARK, toolCallIds } from './openaiToolCalls.js';

/** The name this adapter gives the blocks it keeps. */
export const ADAPTER = 'openai-compatible';

/**
 * The most bytes of a reply's reasoning that are kept to send back. Past it
 * the reply fails before any tool runs: a server that needs the reasoning
 * back would refuse the next request.
 */
export const MAX_REPLAY_BYTES = 1024 * 1024;

/**
 * Used when the client gives no secret that lasts. It is made new each time
 * the core starts, so the reasoning in a saved chat is then not sent after a
 * restart, and a server that wants all of it back refuses to go on.
 */
export const ACCOUNT_SECRET = randomBytes(32);

/**
 * Names the account a key belongs to without revealing the key: reasoning
 * kept with one key is never sent with another, even to the same server. The
 * secret is never saved in a chat, which alone cannot check a guessed key.
 */
export function accountOf(apiKey: string, secret: string | Buffer): string {
  return createHmac('sha256', secret).update(apiKey).digest('hex').slice(0, 16);
}

/** Whether a message sent carries a model's earlier reasoning back. */
export function carriesReplay(
  message: OpenAI.Chat.Completions.ChatCompletionMessageParam,
): boolean {
  return (
    (message.role === 'assistant' && Array.isArray(message.content)) ||
    'reasoning_content' in message ||
    'reasoning' in message ||
    'reasoning_details' in message ||
    ('tool_calls' in message && (message.tool_calls ?? []).some((call) => 'extra_content' in call))
  );
}

/**
 * What a reply carried beside its text and tool calls that the server
 * documents taking back in requests, each under its own name.
 */
export interface Replay {
  readonly account: string;
  /** The whole content, when it was a list that held more than the answer. */
  readonly content?: readonly unknown[];
  readonly reasoning_content?: string;
  readonly reasoning?: string;
  readonly reasoning_details?: readonly unknown[];
  /** The `extra_content` of each tool call, by the call's key. */
  readonly callExtras?: Readonly<Record<string, unknown>>;
}

/** The answer in one item of a content, or in a content that is a plain string. */
export function textOf(item: unknown): string | undefined {
  if (typeof item === 'string') {
    return item;
  }
  const { type, text } = (item ?? {}) as { type?: unknown; text?: unknown };
  return type === 'text' && typeof text === 'string' ? text : undefined;
}

/** One stretch of thinking in a content that is a list. */
interface ThinkingItem {
  readonly type: 'thinking';
  readonly thinking: unknown[];
  closed?: boolean;
  signature?: string;
}

/**
 * The content of a reply as the list it would be in one piece. It streams in
 * small pieces, and those of one text or one stretch of thinking are joined.
 */
export class ListedContent {
  readonly #items: ({ type: 'text'; text: string } | ThinkingItem)[] = [];

  addText(text: string): void {
    const last = this.#items.at(-1);
    if (last?.type === 'text') {
      last.text += text;
    } else {
      this.#items.push({ type: 'text', text });
    }
  }

  /** Adds a piece of thinking, and says how many bytes it holds. Any other item is passed over. */
  add(item: unknown): number {
    const { type, thinking, closed, signature } = (item ?? {}) as Record<string, unknown>;
    if (type !== 'thinking' || !Array.isArray(thinking)) {
      return 0;
    }
    let last = this.#items.at(-1);
    // A signature is of the thinking before it, so what follows stands apart.
    if (last?.type !== 'thinking' || last.signature !== undefined) {
      last = { type: 'thinking', thinking: [] };
      this.#items.push(last);
    }
    let bytes = 0;
    for (const piece of thinking as unknown[]) {
      const text = textOf(piece);
      const before = last.thinking.at(-1) as { type?: unknown; text: string } | undefined;
      if (text === undefined) {
        last.thinking.push(piece);
        bytes += Buffer.byteLength(JSON.stringify(piece));
        continue;
      }
      if (before?.type === 'text') {
        before.text += text;
      } else {
        last.thinking.push({ type: 'text', text });
      }
      bytes += Buffer.byteLength(text);
    }
    if (typeof closed === 'boolean') {
      last.closed = closed;
    }
    if (typeof signature === 'string') {
      last.signature = signature;
      bytes += Buffer.byteLength(signature);
    }
    return bytes;
  }

  /** The list, when it holds more than the answer, which is kept as text already. */
  beyondText(): readonly unknown[] | undefined {
    return this.#items.some(({ type }) => type !== 'text') ? this.#items : undefined;
  }
}

/** A reply's own data that is too large, or does not fit together. */
export class ReplayError extends ModelError {}

/**
 * Adds what a later piece of a call's extra content says to what came
 * before. Objects are joined name by name. A value that is set stays as it
 * is: the same value again is fine, another one is refused.
 */
export function joinExtra(before: unknown, piece: unknown): unknown {
  if (before === undefined) {
    return piece;
  }
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (isObject(before) && isObject(piece)) {
    // Built from entries, so every name, `__proto__` too, stays a field.
    return Object.fromEntries([
      ...Object.entries(before).filter(([name]) => !Object.hasOwn(piece, name)),
      ...Object.entries(piece).map(([name, value]) => [
        name,
        joinExtra(Object.hasOwn(before, name) ? before[name] : undefined, value),
      ]),
    ]);
  }
  if (JSON.stringify(before) === JSON.stringify(piece)) {
    return before;
  }
  throw new ReplayError('unexpected', 'the server sent two different values for a tool call');
}

/**
 * The data a reply kept to send back, when it was kept by this adapter from
 * the same address and model with the same key. Anything else stays here.
 */
function replayOf(
  message: ModelRequest['messages'][number],
  to: { readonly endpoint: string; readonly model: string; readonly account: string },
): Replay | undefined {
  for (const part of message.parts) {
    if (
      part.kind === 'provider' &&
      part.source.adapter === ADAPTER &&
      part.source.endpoint === to.endpoint &&
      part.source.model === to.model
    ) {
      const block = part.source.block as Partial<Replay> | null;
      if (typeof block === 'object' && block !== null && block.account === to.account) {
        return block as Replay;
      }
    }
  }
  return undefined;
}

function toContentPart(piece: Piece): OpenAI.Chat.Completions.ChatCompletionContentPart {
  return 'text' in piece
    ? { type: 'text', text: piece.text }
    : { type: 'image_url', image_url: { url: piece.image.url } };
}

/**
 * The history as Chat Completions takes it. A reply with tool requests
 * carries them as tool calls. Each result is a message of its own with the
 * role `tool`, naming its request, and what the person wrote comes after. Such a
 * message takes text alone, so the images of results stand in that one too, each
 * after the first line of its result. Without `to`, no reasoning is sent back.
 */
export function toChatMessages(
  messages: ModelRequest['messages'],
  to: { readonly endpoint: string; readonly model: string; readonly account: string } | undefined,
  imageData?: ModelRequest['imageData'],
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const { ids, idOf } = toolCallIds();
  const sent: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];
  for (const message of messages) {
    const text = messageText(message);
    if (message.role === 'assistant') {
      const requests = message.parts.flatMap((part) =>
        part.kind === 'tool-request' ? [part.request] : [],
      );
      const replay = to === undefined ? undefined : replayOf(message, to);
      // Each under the name it came with: a server is sent back only what it sent.
      const reasoning = {
        ...(typeof replay?.reasoning_content === 'string'
          ? { reasoning_content: replay.reasoning_content }
          : {}),
        ...(typeof replay?.reasoning === 'string' ? { reasoning: replay.reasoning } : {}),
        ...(Array.isArray(replay?.reasoning_details)
          ? { reasoning_details: replay.reasoning_details }
          : {}),
      };
      // A list holds the text too, in its place among the thinking.
      const listed = Array.isArray(replay?.content)
        ? (replay.content as OpenAI.Chat.Completions.ChatCompletionContentPartText[])
        : undefined;
      const extraOf = (key: string): unknown => {
        const extras = replay?.callExtras;
        return typeof extras === 'object' && Object.hasOwn(extras, key) ? extras[key] : undefined;
      };
      sent.push(
        requests.length === 0
          ? { role: 'assistant', content: listed ?? text, ...reasoning }
          : {
              role: 'assistant',
              content: listed ?? (text === '' ? null : text),
              ...reasoning,
              tool_calls: requests.map((request) => {
                const extra = extraOf(request.key);
                return {
                  id: idOf(request),
                  type: 'function' as const,
                  function: {
                    name: request.name,
                    // What was written badly is no JSON a server would take.
                    // Its result says what was wrong.
                    arguments: request.state === 'valid' ? JSON.stringify(request.input) : '{}',
                  },
                  ...(extra === undefined ? {} : { extra_content: extra }),
                };
              }),
            },
      );
      continue;
    }
    for (const part of message.parts) {
      if (part.kind === 'tool-result') {
        sent.push({
          role: 'tool',
          tool_call_id: ids.get(part.result.requestKey) ?? '',
          content: part.result.failed
            ? `${TOOL_FAILURE_MARK}${part.result.content}`
            : part.result.content,
        });
      }
    }
    const results = message.parts.some((part) => part.kind === 'tool-result');
    const said = piecesOf(message.parts, imageData);
    const pieces = [
      ...message.parts.flatMap((part): readonly Piece[] =>
        part.kind === 'tool-result' && part.result.images !== undefined
          ? [
              { text: `From the result above: ${part.result.content.split('\n', 1)[0] ?? ''}\n\n` },
              ...imagePieces(part.result.images, imageData),
            ]
          : [],
      ),
      ...(results && onlyText(said) === '' ? [] : said),
    ];
    if (!results || pieces.length > 0) {
      sent.push({ role: 'user', content: onlyText(pieces) ?? pieces.map(toContentPart) });
    }
  }
  return sent;
}
