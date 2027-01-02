import type { ChatMessage, MessagePart } from '../providers/model.js';
import { DO_NEXT, STOPPED_DURING } from './sentMessages.js';
import { NOT_KNOWN_RESULT, type ToolResult } from '../tools/tools.js';

// A message the person sent while the model worked can be kept as a job of its
// own, for after this one. From then on its words ask for nothing here: they
// come back as a message of the person when the job starts. What became of
// such a message is read from the conversation itself, so that a chat that is
// opened again, or was made shorter, says the same as the one that ran.

/**
 * What became of a message that was kept.
 * - `next`: nothing yet.
 * - `started`: its words came back as the message that begins a turn.
 * - `dropped`: the model took it out, since it is not needed any more.
 * - `taken`: the person took it back.
 */
export type KeptState = 'next' | 'started' | 'dropped' | 'taken';

const TAKEN_BACK = /^\[From iCode, not from the person: they took back message (\d+),/;

export function takenBackNote(number: number): string {
  return `[From iCode, not from the person: they took back message ${String(number)}, which was kept as a next task. It does not start. Do nothing of what it asks for unless they ask for it again.]`;
}

type TextPart = Extract<MessagePart, { kind: 'text' }>;

/** Whether a message was kept, as far as the answer to the request says. What is not known counts as kept. */
function wasKept({ failed, content }: ToolResult): boolean {
  return !failed || content === STOPPED_DURING || content === NOT_KNOWN_RESULT;
}

/** Whether two messages have the same words and the same images. */
function saysTheSame(one: TextPart, other: TextPart): boolean {
  const ids = ({ images }: TextPart): string => (images ?? []).map(({ id }) => id).join();
  return one.text.trim() === other.text.trim() && ids(one) === ids(other);
}

/**
 * The messages that were kept, each by its part of the conversation, with
 * what became of it. The messages are given from the beginning.
 */
export function keptIn(messages: readonly ChatMessage[]): ReadonlyMap<MessagePart, KeptState> {
  const states = new Map<MessagePart, KeptState>();
  /** The last message of each number. */
  const sent = new Map<number, MessagePart>();
  const asked = new Map<string, { readonly number: number; readonly drop: boolean }>();
  for (const { role, parts } of messages) {
    for (const [place, part] of parts.entries()) {
      if (part.kind === 'tool-request') {
        const { request } = part;
        if (request.name === DO_NEXT && request.state === 'valid') {
          const { message, drop } = request.input;
          if (typeof message === 'number') {
            asked.set(request.key, { number: message, drop: drop === true });
          }
        }
      } else if (part.kind === 'tool-result') {
        const about = asked.get(part.result.requestKey);
        const kept = about === undefined ? undefined : sent.get(about.number);
        if (about !== undefined && kept !== undefined && wasKept(part.result)) {
          if (!about.drop) {
            states.set(kept, 'next');
          } else if (states.has(kept)) {
            states.set(kept, 'dropped');
          }
        }
      } else if (part.kind === 'text' && role === 'user') {
        if (part.sent !== undefined) {
          sent.set(part.sent, part);
          continue;
        }
        // A note of iCode is marked, or stands before the words of the person, which come last.
        if (part.note === true || place < parts.length - 1) {
          const number = TAKEN_BACK.exec(part.text)?.[1];
          const kept = number === undefined ? undefined : sent.get(Number(number));
          if (kept !== undefined && states.has(kept)) {
            states.set(kept, 'taken');
          }
          continue;
        }
        const begun = [...states].find(
          ([one, state]) => state === 'next' && one.kind === 'text' && saysTheSame(one, part),
        );
        if (begun !== undefined) {
          states.set(begun[0], 'started');
        }
      }
    }
  }
  return states;
}

/**
 * The parts of a message of the user in the order they were written: what the
 * person sent before they answered a question stands before that answer.
 */
export function inOrder(parts: readonly MessagePart[]): readonly MessagePart[] {
  const before = (key: string): readonly MessagePart[] =>
    parts.filter((part) => part.kind === 'text' && part.before === key);
  return parts.flatMap((part) =>
    part.kind === 'tool-result'
      ? [...before(part.result.requestKey), part]
      : part.kind === 'text' && part.before !== undefined
        ? []
        : [part],
  );
}
