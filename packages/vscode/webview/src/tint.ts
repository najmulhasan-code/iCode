import { type LinePiece, linePieces } from './diffLines';

// A light tint for a line of code in a box: the words that shape it, and the
// texts and numbers in it. It knows no language, so it is only a help for the
// eye, and a file of prose is left as it is.

export interface TintedPiece extends LinePiece {
  readonly tint?: 'word' | 'value';
}

const WORDS: ReadonlySet<string> = new Set(
  (
    'abstract as async await break case catch class const continue def default defer del do elif else ' +
    'enum except export extends extern final finally fn for from func function go if impl implements import in ' +
    'instanceof interface is lambda let loop match mod module mut namespace new not or and package pass private ' +
    'protected public raise readonly return select static struct super switch throw trait try type typeof use ' +
    'using val var void where while with yield create table insert update into values begin end then fi esac done'
  ).split(' '),
);

/** Files that hold words for people, or only data: nothing in them is a word of a language. */
const PROSE = /\.(md|mdx|markdown|txt|rst|adoc|csv|tsv|log)$/i;

/** The start of a line that is a remark. */
const REMARK = /^\s*(\/\/|#|\*|\/\*|--|<!--)/;

/** The pieces of a line, with those that a reader looks for tinted. */
export function tinted(line: string, path: string): readonly TintedPiece[] {
  const pieces = linePieces(line);
  if (PROSE.test(path) || REMARK.test(line)) {
    return pieces;
  }
  return pieces.flatMap((piece): readonly TintedPiece[] =>
    piece.odd
      ? [piece]
      : piece.text
          .split(/("[^"]*"?|'[^']*'|`[^`]*`|\b[a-z]+\b|\b\d+(?:\.\d+)?\b)/)
          .filter((text) => text !== '')
          .map((text) =>
            /^["'`\d]/.test(text)
              ? { text, odd: false, tint: 'value' }
              : WORDS.has(text)
                ? { text, odd: false, tint: 'word' }
                : { text, odd: false },
          ),
  );
}
