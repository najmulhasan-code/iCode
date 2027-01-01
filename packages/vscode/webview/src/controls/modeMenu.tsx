import { type ReactNode, useEffect, useRef } from 'react';
import { CHANGE_MODES, type ChangeMode } from '../../../src/panelProtocol';
import { Icon } from './controls';

/** The two ways changes are made, as the person reads them. */
export const MODES: Readonly<Record<ChangeMode, { name: string; icon: string; says: string }>> = {
  auto: {
    name: 'Auto',
    icon: 'zap',
    says: 'Changes to files are made at once. Unless you asked for it, iCode still asks about a change it cannot undo, or one that can make code run.',
  },
  ask: { name: 'Ask', icon: 'eye', says: 'iCode asks about each change to a file first.' },
};

/** The two modes to choose from, each with what it does. The arrow keys move between them. */
export function ModeMenu({
  mode,
  onPick,
}: {
  mode: ChangeMode;
  onPick: (mode: ChangeMode) => void;
}): ReactNode {
  return (
    <ChoiceMenu
      label="How changes are made"
      options={CHANGE_MODES}
      chosen={mode}
      words={MODES}
      onPick={onPick}
    />
  );
}

/**
 * A menu of a few choices, one of them chosen, each with its name and a
 * line on what it does. The arrow keys move between them; the cursor starts
 * on the chosen one.
 */
function ChoiceMenu<T extends string>({
  label,
  options,
  chosen,
  words,
  onPick,
}: {
  label: string;
  options: readonly T[];
  chosen: T;
  words: Readonly<Record<T, { name: string; icon: string; says: string }>>;
  onPick: (choice: T) => void;
}): ReactNode {
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    items.current[options.indexOf(chosen)]?.focus();
    // Only when the menu opens: the cursor is not moved under the person later.
  }, []);
  return (
    <div
      role="menu"
      aria-label={label}
      className="flex flex-col p-1"
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const at = items.current.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            (at + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          items.current[next]?.focus();
        }
      }}
    >
      {options.map((one, index) => (
        <button
          key={one}
          ref={(element) => {
            items.current[index] = element;
          }}
          type="button"
          role="menuitemradio"
          // Reached with the arrow keys. The Tab key leaves the menu, which closes it.
          tabIndex={-1}
          aria-checked={one === chosen}
          onClick={() => {
            onPick(one);
          }}
          className="sheet-item flex items-start gap-2 rounded px-2 py-1.5 text-left"
        >
          <Icon name={words[one].icon} className="mt-0.5" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span>{words[one].name}</span>
            <span className="text-[0.92em] text-[var(--vscode-descriptionForeground)]">
              {words[one].says}
            </span>
          </span>
          {one === chosen && <Icon name="check" className="mt-0.5" />}
        </button>
      ))}
    </div>
  );
}
