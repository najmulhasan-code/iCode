import { type Drawing, withBlockReplaced } from '@icode/protocol';
import type { ReplyPart } from '../chats/replyParts';

const asSaid = ({ kind, text }: Drawing) => ({ word: kind, text });

/** The parts of a reply with a corrected drawing where the failed one stood. */
export function withRedrawn(
  parts: readonly ReplyPart[],
  was: Drawing,
  now: Drawing,
): readonly ReplyPart[] {
  const changed = [...parts];
  for (const [at, part] of parts.entries()) {
    const text =
      part.kind === 'text' ? withBlockReplaced(part.text, asSaid(was), asSaid(now)) : undefined;
    if (part.kind === 'text' && text !== undefined) {
      changed[at] = { ...part, text };
      break;
    }
  }
  return changed;
}
