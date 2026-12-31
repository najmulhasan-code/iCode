/**
 * The words that say which way a drawing runs, for the kinds that can run
 * another way. Each turns a drawing from one side to the other.
 */
const DIRECTIONS: readonly (readonly [RegExp, across: string, down: string])[] = [
  [
    /^(\s*(?:flowchart|graph|flowchart-elk|swimlane(?:-beta)?)[ \t]+)(LR|RL|TB|TD|BT)\b/m,
    'LR',
    'TB',
  ],
  [/^(\s*direction[ \t]+)(LR|RL|TB|TD|BT)\b/m, 'LR', 'TB'],
  [
    /^(\s*(?:stateDiagram(?:-v2)?|classDiagram(?:-v2)?|erDiagram)[ \t]*\n)()/m,
    'direction LR\n',
    'direction TB\n',
  ],
  [/^(\s*gitGraph)([ \t]+(?:LR|TB|BT))?:?/m, ' LR:', ' TB:'],
  [/^(\s*timeline)([ \t]+(?:LR|TD))?\b/m, ' LR', ' TD'],
];

/** The kinds that say how many parts stand side by side, and the line that has them in one column. */
const IN_ROWS = /^\s*C4\w+/m;
const ONE_COLUMN = '\nUpdateLayoutConfig($c4ShapeInRow="1", $c4BoundaryInRow="1")';

/** The same drawing the other way round, or undefined when its kind has one way only. */
export function turned(text: string): string | undefined {
  for (const [words, across, down] of DIRECTIONS) {
    const found = words.exec(text);
    if (found !== null) {
      const now = found[2]?.trim() ?? '';
      const first = /timeline|gitGraph/.test(found[1] ?? '') ? 'LR' : 'TB';
      const runsAcross = /LR|RL/.test(now === '' ? first : now);
      return text.replace(words, `$1${runsAcross ? down : across}`);
    }
  }
  return IN_ROWS.test(text) && !text.includes('UpdateLayoutConfig')
    ? `${text}${ONE_COLUMN}`
    : undefined;
}
