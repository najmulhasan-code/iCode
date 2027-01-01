import type { NotDrawn } from '../messages';

/** The most characters of what a library said that are passed on. */
const MOST = 300;
/** A list of what could stand in a place helps only while it is short. */
const MOST_EXPECTED = 4;

/**
 * The lines of a text that Mermaid counts, each by its number in the text as
 * the model wrote it. Mermaid takes out what stands before the drawing and
 * every comment first, with the empty lines before it, and counts the rest.
 */
function countedLines(text: string): readonly number[] {
  const lines = text.split('\n').map((line, at) => ({ line, number: at + 1 }));
  const start = lines.findIndex(({ line }) => line.trim() !== '');
  let rest = lines.slice(Math.max(start, 0));
  if (rest[0]?.line.trim() === '---') {
    const end = rest.findIndex(({ line }, at) => at > 0 && line.trim() === '---');
    rest = rest.slice(end + 1);
  }
  const counted: number[] = [];
  let empty: number[] = [];
  let inside = false;
  for (const { line, number } of rest) {
    const bare = line.trim();
    if (inside || bare.startsWith('%%')) {
      inside = (inside || bare.startsWith('%%{')) && !bare.endsWith('}%%');
      empty = [];
    } else if (bare === '') {
      empty.push(number);
    } else {
      counted.push(...(counted.length === 0 ? [] : empty), number);
      empty = [];
    }
  }
  return counted;
}

/** What Mermaid's older languages say beside their words. */
interface Hash {
  readonly text?: unknown;
  readonly token?: unknown;
  readonly expected?: unknown;
  readonly loc?: { readonly first_line?: unknown };
}

/** Mermaid's name for the end of the text. */
const END = 1;

/** What stood where something else was expected. */
function met({ text: sign, token }: Hash, text: string, shown: string, mark: string): string {
  if (token === END) {
    return 'the text ends, and something is not closed: look here first';
  }
  const from = typeof sign === 'string' && sign !== '' ? sign : shown.slice(mark.indexOf('^'));
  const first = from.split('\n', 1)[0]?.trim() ?? '';
  // Mermaid writes some signs in a way of its own before it reads them.
  return first === ''
    ? 'the line ends too early'
    : text.includes(first)
      ? `unexpected "${first.slice(0, 40)}"`
      : 'this line cannot be read';
}

/**
 * What a library says of a text it cannot draw, short enough for a model and
 * with the line in the text as the model wrote it. Nothing is guessed: what
 * the library said is what is told.
 */
export function problemOf(error: unknown, text: string): NotDrawn {
  const said = error instanceof Error ? error.message : String(error);
  const hash = (
    typeof error === 'object' && error !== null && 'hash' in error ? error.hash : undefined
  ) as Hash | undefined;
  const [head = '', shown = '', mark = ''] = said.split('\n');
  const counted = countedLines(text);
  const number =
    hash?.token === END ? Number(hash.loc?.first_line) : Number(/\bline (\d+)/.exec(head)?.[1]);
  // A text that ends too early is wrong after its last line.
  const line = number > counted.length ? counted.at(-1) : counted[number - 1];
  const placed = line === undefined ? {} : { line };
  if (mark.includes('^') && hash !== undefined) {
    const expected = Array.isArray(hash.expected) ? hash.expected.map(String) : [];
    return {
      why: [
        met(hash, text, shown, mark),
        expected.length > 0 && expected.length <= MOST_EXPECTED
          ? `, expected ${expected.map((one) => one.replace(/^'|'$/g, '')).join(' or ')}`
          : '',
      ].join(''),
      ...placed,
    };
  }
  // The text itself is repeated at the end of some messages.
  const [words = ''] = said.split(/ for text: |\. Parse error|\n/);
  return {
    why:
      words
        .replace(/^Parsing failed: /, '')
        .slice(0, MOST)
        .trim() || 'it could not be read',
    ...placed,
  };
}
