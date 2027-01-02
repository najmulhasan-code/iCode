/** The past turns of an opened chat, grouped the way the page draws a turn. */

import type { PastEntry, PastPart, StopReason, ThinkingNote } from '@icode/protocol';
import type { ChatFile } from './chatFile.js';

interface Gathering {
  readonly kind: 'reply';
  readonly parts: PastPart[];
  stopReason?: StopReason;
  elapsedMs?: number;
  thinking?: ThinkingNote[];
}

/**
 * The past turns of a chat, in order. Each turn is what the person wrote,
 * then one reply that holds, in the order they came, the text of each of
 * the model's replies and the tools they asked for. A failure or a notice
 * follows where it happened.
 *
 * @param elsewhere Whether another window is answering in the chat now. When
 *   none is, a turn without an end broke off.
 */
export function pastEntries(
  { reading, damage, newer, tail }: Pick<ChatFile, 'reading' | 'damage' | 'newer' | 'tail'>,
  elsewhere: boolean,
): PastEntry[] {
  const entries: PastEntry[] = [];
  let turn: number | undefined;
  let reply: Gathering | undefined;
  let call = 0;
  /** The reply of the turn, begun when the turn has none since its last other entry. */
  const replyOf = (): Gathering => {
    if (reply === undefined) {
      reply = { kind: 'reply', parts: [] };
      entries.push(reply);
    }
    return reply;
  };
  for (const entry of reading.display) {
    if (entry.turn !== turn) {
      turn = entry.turn;
      reply = undefined;
      call = 0;
    }
    switch (entry.kind) {
      case 'user':
        reply = undefined;
        entries.push({
          kind: 'user',
          text: entry.text,
          ...(entry.images === undefined ? {} : { images: entry.images }),
          ...(entry.at === undefined || entry.at === 0 ? {} : { at: entry.at }),
        });
        break;
      case 'reply': {
        const gathering = replyOf();
        if (entry.text !== '') {
          gathering.parts.push({ kind: 'text', text: entry.text });
        }
        // The turn's last reply says how the turn stopped and how long it took.
        if (entry.stopReason !== undefined) {
          gathering.stopReason = entry.stopReason;
        }
        if (entry.elapsedMs !== undefined) {
          gathering.elapsedMs = entry.elapsedMs;
        }
        if (entry.thinking !== undefined) {
          // A reply's thinking comes before its tools: it follows those the turn asked for so far.
          const afterCall = call;
          gathering.thinking = [
            ...(gathering.thinking ?? []),
            ...entry.thinking.map((note) => ({ ...note, afterCall })),
          ];
        }
        break;
      }
      case 'tool':
        replyOf().parts.push({
          kind: 'tool',
          call,
          name: entry.name,
          ...(entry.target === undefined ? {} : { target: entry.target }),
          state: entry.state,
          ...(entry.summary === undefined ? {} : { summary: entry.summary }),
          ...(entry.output === undefined ? {} : { output: entry.output }),
        });
        call += 1;
        break;
      case 'sent':
        replyOf().parts.push({
          kind: 'sent',
          text: entry.text,
          ...(entry.images === undefined ? {} : { images: entry.images }),
          ...(entry.state === undefined ? {} : { state: entry.state }),
        });
        break;
      case 'error':
        reply = undefined;
        entries.push({
          kind: 'error',
          failure: entry.failure,
          ...(entry.elapsedMs === undefined ? {} : { elapsedMs: entry.elapsedMs }),
        });
        break;
      case 'notice':
        reply = undefined;
        if (entry.notice === 'open' && (newer || damage !== undefined)) {
          // Its end may be among what cannot be read, which is said below.
          break;
        }
        entries.push(
          entry.notice === 'not-saved'
            ? { kind: 'notice', notice: entry.notice, why: entry.why }
            : {
                kind: 'notice',
                notice: entry.notice === 'open' && !elsewhere ? 'interrupted' : entry.notice,
              },
        );
        break;
    }
  }
  // A line of which only a part arrived is mostly the next step of a turn that
  // broke off, or is arriving now. After a turn that ended it was what the
  // person wrote next, and nothing else tells that it is missing.
  const lost = tail === 'unfinished' && reading.open === undefined && !elsewhere;
  if (newer || damage !== undefined) {
    entries.push({ kind: 'notice', notice: newer ? 'newer' : 'damaged' });
  } else if (tail === 'damaged' || lost) {
    entries.push({ kind: 'notice', notice: 'last-damaged' });
  }
  return entries;
}
