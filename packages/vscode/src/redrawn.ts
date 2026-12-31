import { codeBlocks, type Drawing } from '@icode/protocol';
import type { ReplyPart } from './panelProtocol';

/** A drawing as a code block, behind a fence that nothing inside can close. */
function asBlock({ kind, text }: Drawing, indent: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return [`${fence}${kind}`, ...text.split('\n'), fence].map((line) => indent + line).join('\n');
}

/** The parts of a reply with a corrected drawing where the failed one stood. */
export function withRedrawn(
  parts: readonly ReplyPart[],
  was: Drawing,
  now: Drawing,
): readonly ReplyPart[] {
  return parts.map((part) => {
    if (part.kind !== 'text') {
      return part;
    }
    let text = '';
    let from = 0;
    for (const block of codeBlocks(part.text)) {
      if (block.word === was.kind && block.text === was.text) {
        const indent = /^[ \t]*/.exec(part.text.slice(block.start))?.[0] ?? '';
        text += part.text.slice(from, block.start) + asBlock(now, indent);
        from = block.end;
      }
    }
    return from === 0 ? part : { ...part, text: text + part.text.slice(from) };
  });
}
