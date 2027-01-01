// The code blocks of a reply. The core finds the drawings of a reply in them,
// and a client the place of one that is corrected, so both read them alike.

/** A code block of a Markdown text. */
export interface CodeBlock {
  /** The word after the opening fence, or an empty text. */
  readonly word: string;
  /** What stands between the fences, without the last line end. */
  readonly text: string;
  /** Where the block begins in the text, its opening fence included, and where it ends. */
  readonly start: number;
  readonly end: number;
  /**
   * Whether its own closing fence is there. Without one, what was written
   * after the block is in it: up to the end of the text, or up to the closing
   * fence of a later block.
   */
  readonly closed: boolean;
}

const OPENING = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;

/** Whether a line in a block begins another one, which the same closing fence would end. */
function opensAnother(line: string, fence: string): boolean {
  const [, , other = '', word = ''] = OPENING.exec(line) ?? [];
  return word !== '' && other.startsWith(fence);
}

/**
 * The code blocks of a Markdown text, in order. A block without a closing
 * fence reaches to the end of the text, as Markdown has it. A block inside a
 * list is found as well: its lines lose the indent of its fence.
 */
export function codeBlocks(text: string): readonly CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let open:
    { indent: string; fence: string; word: string; start: number; lines: string[] } | undefined;
  const close = (end: number, fenced: boolean): void => {
    if (open !== undefined) {
      const { word, start, lines, fence } = open;
      const closed = fenced && !lines.some((line) => opensAnother(line, fence));
      blocks.push({ word, text: lines.join('\n'), start, end, closed });
      open = undefined;
    }
  };
  let at = 0;
  for (const whole of text.split('\n')) {
    const line = whole.replace(/\r$/, '');
    if (open === undefined) {
      const [, indent = '', fence, word = ''] = OPENING.exec(line) ?? [];
      if (fence !== undefined) {
        open = { indent, fence, word, start: at, lines: [] };
      }
    } else {
      const bare = line.trim();
      if (bare.startsWith(open.fence) && bare === bare.charAt(0).repeat(bare.length)) {
        close(at + line.length, true);
      } else {
        const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
        open.lines.push(line.slice(Math.min(indent, open.indent.length)));
      }
    }
    at += whole.length + 1;
  }
  close(text.length, false);
  return blocks;
}

/** What a code block says, wherever it stands. */
type Said = Pick<CodeBlock, 'word' | 'text'>;

/** A code block behind a fence that nothing inside can close. */
function asBlock({ word, text }: Said, indent: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return [`${fence}${word}`, ...text.split('\n'), fence].map((line) => indent + line).join('\n');
}

/**
 * A Markdown text with `now` in the place of its first block that says `was`,
 * as deep in a list as that one. Undefined when no block says it.
 */
export function withBlockReplaced(text: string, was: Said, now: Said): string | undefined {
  const old = codeBlocks(text).find((block) => block.word === was.word && block.text === was.text);
  if (old === undefined) {
    return undefined;
  }
  const indent = /^[ \t]*/.exec(text.slice(old.start))?.[0] ?? '';
  return text.slice(0, old.start) + asBlock(now, indent) + text.slice(old.end);
}
