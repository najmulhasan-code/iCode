// How much a model thinks: the words for each level, and the line a level is picked in.
import type { ReactNode } from 'react';
import type { Level, ModelAccess } from '../../../src/providers/pickList';

/** Each level as it is drawn, and in full for a hint and a screen reader. */
export const LEVEL_WORDS: Readonly<Record<Level | 'default', { word: string; full: string }>> = {
  default: { word: 'Default', full: 'Default' },
  low: { word: 'Low', full: 'Low' },
  medium: { word: 'Medium', full: 'Medium' },
  high: { word: 'High', full: 'High' },
  xhigh: { word: 'Extra', full: 'Extra high' },
  max: { word: 'Max', full: 'Max' },
};

const LEVELS_HINT = 'How much it thinks. More is slower and can cost more.';

/** The level the button of the message box shows: the one chosen, unless the model does not have it. */
export function levelInUse(access: ModelAccess | null): Level | undefined {
  return access?.level !== undefined && access.levels?.includes(access.level) !== false
    ? access.level
    : undefined;
}

/** The levels of a model in one line, its own default first. */
export function LevelLine({
  levels,
  chosen,
  onPick,
}: {
  levels: readonly Level[];
  chosen: Level | 'default';
  onPick: (level: Level | 'default') => void;
}): ReactNode {
  return (
    <div role="group" aria-label={LEVELS_HINT} className="level-line">
      {(['default', ...levels] as const).map((level) => {
        const { word, full } = LEVEL_WORDS[level];
        return (
          <button
            key={level}
            type="button"
            aria-label={full}
            aria-pressed={level === chosen}
            title={word === full ? LEVELS_HINT : `${full}. ${LEVELS_HINT}`}
            data-word={word}
            className="level"
            onClick={(event) => {
              // The second click of a double click on a model lands here, once its levels came up.
              if (event.detail <= 1) {
                onPick(level);
              }
            }}
          >
            {word}
          </button>
        );
      })}
    </div>
  );
}
