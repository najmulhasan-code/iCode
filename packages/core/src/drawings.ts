import { type Drawing, type DrawingProblem, MAX_DRAWING_PROBLEM } from '@icode/protocol';
import { oneLine } from './oneLine.js';

// The drawings in what a model writes. Each is a code block that begins with a
// word the client draws. Which of them came out only the client can say. What
// the model is told of one that did not is worded here, so that it reads the
// same whoever drew it.

/** A code block of a Markdown text. */
export interface CodeBlock {
  /** The word after the opening fence, or an empty text. */
  readonly word: string;
  /** What stands between the fences, without the last line end. */
  readonly text: string;
  /** Where the block begins in the text, its opening fence included, and where it ends. */
  readonly start: number;
  readonly end: number;
}

const OPENING = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;

/**
 * The code blocks of a Markdown text, in order. A block without a closing
 * fence reaches to the end of the text, as Markdown has it. A block inside a
 * list is found as well: its lines lose the indent of its fence.
 */
export function codeBlocks(text: string): readonly CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let open:
    { indent: string; fence: string; word: string; start: number; lines: string[] } | undefined;
  const close = (end: number): void => {
    if (open !== undefined) {
      const { word, start, lines } = open;
      blocks.push({ word, text: lines.join('\n'), start, end });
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
        close(at + line.length);
      } else {
        const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
        open.lines.push(line.slice(Math.min(indent, open.indent.length)));
      }
    }
    at += whole.length + 1;
  }
  close(text.length);
  return blocks;
}

/** A text without some of its blocks, and without the white space that is left around it. */
export function withoutBlocks(text: string, blocks: readonly CodeBlock[]): string {
  let rest = '';
  let from = 0;
  for (const { start, end } of blocks) {
    rest += text.slice(from, start);
    from = end;
  }
  return (rest + text.slice(from)).trim();
}

/** A drawing that could not be drawn, with what the client said of it. */
export interface NotDrawn extends Omit<DrawingProblem, 'drawing'> {
  readonly drawing: Drawing;
}

/** The most characters of a line that the model is reminded of. */
const MOST_OF_LINE = 160;

/** One drawing that failed, in one line: which it is, where it is wrong, and what is wrong. */
function described({ drawing, problem, line }: NotDrawn): string {
  const lines = drawing.text.split('\n');
  const first = oneLine(lines.find((one) => one.trim() !== '') ?? '', MOST_OF_LINE);
  const there = line === undefined ? undefined : oneLine(lines[line - 1] ?? '', MOST_OF_LINE);
  return [
    `The ${drawing.kind} block`,
    first === undefined ? ' that is empty' : ` that begins with "${first}"`,
    there === undefined ? '' : `, at line ${String(line)}, "${there}"`,
    `: ${oneLine(problem, MAX_DRAWING_PROBLEM) ?? 'it could not be drawn'}`,
  ].join('');
}

/**
 * What the model is told of drawings that failed, in the turn that wrote them.
 * It writes only the blocks again: they take the places of the failed ones.
 */
export function correctNote(failed: readonly NotDrawn[]): string {
  const [these, each] =
    failed.length === 1
      ? ['a drawing of your reply', 'this block']
      : [`${String(failed.length)} drawings of your reply`, 'each of these blocks, in this order,'];
  return [
    `[From iCode, not from the person: the chat could not draw ${these}. The person sees an empty place there and nothing of this message.]`,
    failed.map((one) => `- ${described(one)}`).join('\n'),
    `Write ${each} again, whole and corrected, and no other words: what you write takes the empty place. When you cannot correct it, write it in a simpler way.`,
  ].join('\n\n');
}

/** What the model is told with the next message of the person, of drawings that stayed as they were. */
export function notDrawnNote(failed: readonly NotDrawn[]): string {
  return `[From iCode, not from the person: these drawings of your last reply could not be drawn, and the person sees their text in their place. Correct them when they still matter to what the person wants now.\n${failed.map((one) => `- ${described(one)}`).join('\n')}]`;
}
