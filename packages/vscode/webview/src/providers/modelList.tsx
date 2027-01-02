// The list a model is picked from, with its search.
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { Icon } from '../controls/controls';
import { LEVEL_WORDS, LevelLine } from './levels';
import type {
  Level,
  ModelAccess,
  ModelLine,
  ModelsNote,
  PickedModel,
} from '../../../src/providers/pickList';

/** What a search finds: the letters typed, anywhere in a name or an id, in any case. */
function matchingModels(items: readonly ModelLine[], query: string): readonly ModelLine[] {
  const wanted = query.trim().toLowerCase();
  return wanted === ''
    ? items
    : items.filter(
        (item) =>
          item.id.toLowerCase().includes(wanted) ||
          (item.name?.toLowerCase().includes(wanted) ?? false),
      );
}

/** Tells a model of the list apart: by its id and the key it is of. */
const markOf = (line: ModelLine): string => `${line.key ?? ''} ${line.id}`;

/** What is said after the name of a model. Why it is apart comes first: a long id is cut at its end. */
function aboutOf(line: ModelLine): { words: string; id: string } {
  const why = [
    ...(line.shelf === 'other' ? ['not for chat'] : []),
    ...(line.retires !== undefined
      ? [`retires ${line.retires}`]
      : line.shelf === 'older'
        ? ['older']
        : []),
  ];
  return {
    words: why.join(', '),
    id: line.name === undefined ? '' : `${why.length > 0 ? ', ' : ''}${line.id}`,
  };
}

/**
 * The models of the provider with a line to search them. A name that is
 * typed and is not the id of a listed model can be used as it is: a server
 * need not list what it runs. The cursor stays in the search line. The
 * arrow keys up and down move the highlight, and left and right change the
 * level of the highlighted model, which counts once the model is picked.
 */
export function ModelList({
  models,
  access,
  onPick,
}: {
  models: ModelsNote;
  access: ModelAccess | null;
  onPick: (id: string, choice: PickedModel) => void;
}): ReactNode {
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  // The highlight follows a model, by its id: a list that comes again must not move it to another.
  const [moved, setMoved] = useState<string | null>(null);
  useEffect(() => {
    search.current?.focus();
  }, []);
  // The level the arrow keys moved a model to, until it is picked.
  const [leveled, setLeveled] = useState<{ mark: string; level: Level | 'default' } | null>(null);
  const listed = models.state === 'ready' ? models.items : [];
  // With the models of several saved keys, each key keeps its own together.
  const groups = models.state === 'ready' && models.groups !== undefined ? models.groups : [];
  // A name that is typed goes to the key in use. Without one, none is offered.
  const typedFor = groups.find((group) => group.inUse === true);
  // The model in use has its line, and with it its levels, also where the
  // provider does not list it.
  const unlisted: ModelLine | undefined =
    models.state !== 'loading' &&
    access?.id !== undefined &&
    !listed.some((item) => item.inUse === true)
      ? {
          id: access.id,
          inUse: true,
          ...(access.model === undefined || access.model === access.id
            ? {}
            : { name: access.model }),
          ...(typedFor === undefined ? {} : { key: typedFor.id }),
        }
      : undefined;
  const items = unlisted === undefined ? listed : [unlisted, ...listed];
  // What the engine says of the model in use is newer than the list.
  const live = (line: ModelLine): ModelAccess | undefined =>
    line.inUse === true && access !== null && line.id === access.id ? access : undefined;
  const levelsOf = (line: ModelLine | undefined): readonly Level[] =>
    line === undefined ? [] : (live(line)?.levels ?? line.levels ?? []);
  const levelOf = (line: ModelLine, mark: string): Level | 'default' => {
    if (leveled?.mark === mark) {
      return leveled.level;
    }
    const kept = (live(line) ?? line).level;
    return kept !== undefined && levelsOf(line).includes(kept) ? kept : 'default';
  };
  const typed = query.trim();
  // The models usually chosen come first and alone. The others are one
  // press away, and a search looks through all of them.
  const [all, setAll] = useState(false);
  const apart = items.filter((item) => item.shelf !== undefined && item.inUse !== true).length;
  // With nothing else to show, the others are the list.
  const wide = all || typed !== '' || apart === items.length;
  // The models usually chosen stay on top, then the older ones, then the rest.
  const rank = (line: ModelLine): number =>
    line.shelf === undefined ? 0 : line.shelf === 'older' ? 1 : 2;
  // The model in use is on top when the list opens. It keeps that place while
  // the list is open: another pick must not change the order under the pointer.
  // Decided once, also when no model is in use yet.
  const [first, setFirst] = useState<string | null>();
  if (first === undefined && models.state === 'ready') {
    const inUse = items.find((item) => item.inUse === true);
    setFirst(inUse === undefined ? null : markOf(inUse));
  }
  const places = new Map(groups.map((group, place) => [group.id, place]));
  const groupOf = (line: ModelLine): number => places.get(line.key ?? '') ?? -1;
  const found = matchingModels(items, query)
    .filter(
      (line) => wide || line.shelf === undefined || line.inUse === true || markOf(line) === first,
    )
    .map((line, place) => ({ line, place }))
    .sort(
      (one, other) =>
        groupOf(one.line) - groupOf(other.line) ||
        Number(markOf(other.line) === first) - Number(markOf(one.line) === first) ||
        rank(one.line) - rank(other.line) ||
        one.place - other.place,
    )
    .map(({ line }) => line);
  const rows: readonly { id: string; mark: string; line?: ModelLine }[] = [
    ...found.map((line) => ({ id: line.id, mark: markOf(line), line })),
    // Only when nothing listed matches, and what is typed can be an id.
    ...(typed !== '' &&
    found.every((line) => line === unlisted && line.id !== typed) &&
    !/\s/.test(typed) &&
    (groups.length === 0 || typedFor !== undefined)
      ? [{ id: typed, mark: 'typed' }]
      : []),
  ];
  /** The group a row is of, by its place. A typed name is of none. */
  const groupAt = (place: number): number => {
    const line = rows[place]?.line;
    return line === undefined ? groups.length : groupOf(line);
  };
  /**
   * The names of the keys that stand before a row: its own when it is the
   * first of its key, and any key before it that could not be listed.
   */
  const heads = (index: number): ReactNode =>
    groups
      .slice(
        index === 0 ? 0 : groupAt(index - 1) + 1,
        Math.min(groupAt(index), groups.length - 1) + 1,
      )
      .filter((group) => group.words !== undefined || group.id === rows[index]?.line?.key)
      .map((group) => (
        <li
          key={`group ${group.id}`}
          role="presentation"
          className="px-3 pt-1.5 pb-0.5 text-[0.92em] text-[var(--vscode-descriptionForeground)]"
        >
          {group.label}
          {group.words !== undefined && `: ${group.words}`}
        </li>
      ));
  // Until the person moves it, the highlight is on the name they typed when
  // it can be used, else on the model in use, or on the first line.
  const start = Math.max(
    0,
    rows.findIndex((row) => row.line === undefined),
    rows.findIndex((row) => row.line?.inUse === true),
  );
  const kept = moved === null ? -1 : rows.findIndex((row) => row.mark === moved);
  const highlighted = Math.min(kept === -1 ? start : kept, rows.length - 1);
  const active = rows[highlighted];
  const activeLevels = levelsOf(active?.line);
  const pick = (row: (typeof rows)[number], stay: boolean): void => {
    const level = leveled?.mark === row.mark ? leveled.level : undefined;
    onPick(row.id, {
      ...(row.line?.key === undefined ? {} : { key: row.line.key }),
      ...(level === undefined ? {} : { level }),
      ...(stay ? { stay } : {}),
    });
  };
  // The levels come up under a model once it is in use, so they are brought
  // into view then too. The model itself is brought last, so that it stays in
  // view where both do not fit.
  const levelsShown = active?.line?.inUse === true && activeLevels.length > 0;
  useEffect(() => {
    const row = document.getElementById(`model-row-${String(highlighted)}`);
    if (levelsShown) {
      row?.nextElementSibling?.scrollIntoView({ block: 'nearest' });
    }
    row?.scrollIntoView({ block: 'nearest' });
  }, [highlighted, rows.length, levelsShown]);
  return (
    <>
      <input
        ref={search}
        type="text"
        role="combobox"
        aria-label="Search models or type a model name"
        aria-controls="model-rows"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-activedescendant={
          active === undefined ? undefined : `model-row-${String(highlighted)}`
        }
        placeholder="Search, or type a model name"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setMoved(null);
          setLeveled(null);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (rows.length > 0) {
              const step = event.key === 'ArrowDown' ? 1 : -1;
              setMoved(rows[(highlighted + step + rows.length) % rows.length]?.mark ?? null);
              setLeveled(null);
            }
          } else if (
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
            // With something typed these keys move the cursor in it.
            query === '' &&
            active?.line !== undefined &&
            activeLevels.length > 0
          ) {
            event.preventDefault();
            const choices = ['default', ...activeLevels] as const;
            const step = event.key === 'ArrowRight' ? 1 : -1;
            const level = choices[choices.indexOf(levelOf(active.line, active.mark)) + step];
            if (level !== undefined) {
              setLeveled({ mark: active.mark, level });
            }
          } else if (event.key === 'Enter') {
            // Never a message sent by the form around the sheet.
            event.preventDefault();
            // A key still held down from sending a message chooses nothing.
            if (active !== undefined && !event.repeat) {
              pick(active, false);
            }
          }
        }}
        className="m-1.5 rounded-md border border-[var(--vscode-input-border,transparent)] bg-[var(--vscode-input-background)] px-2 py-1 text-[var(--vscode-input-foreground)] outline-none placeholder:text-[var(--vscode-input-placeholderForeground)] focus:border-[var(--vscode-focusBorder)]"
      />
      <p
        role="status"
        className="px-3 pb-1 text-[0.92em] text-[var(--vscode-descriptionForeground)]"
      >
        {models.state === 'loading'
          ? 'Asking the provider for its models'
          : models.state === 'failed'
            ? `${models.words} You can type a model name.`
            : listed.length === 0
              ? 'The provider listed no models. You can type a model name.'
              : models.more === true
                ? 'The provider has more models than are listed. You can type a name.'
                : rows.length === 0
                  ? 'No model matches.'
                  : ''}
      </p>
      {/* The line of the model does not change its place, so the new level is said here. */}
      <p aria-live="polite" className="sr-only">
        {leveled === null ? '' : LEVEL_WORDS[leveled.level].full}
      </p>
      {/* One thing to scroll, with the button at its end: in a low panel all the room is for models. */}
      <div className="flex min-h-0 flex-col overflow-y-auto">
        <ul
          id="model-rows"
          role="listbox"
          aria-label="Models"
          // The place its words for screen readers are held in, so they do not stretch the sheet.
          className="model-room relative flex-none pb-1"
        >
          {rows.map((row, index) => (
            <Fragment key={row.mark}>
              {heads(index)}
              <li
                id={`model-row-${String(index)}`}
                role="option"
                aria-selected={index === highlighted}
                className="history-item model-row flex cursor-pointer items-baseline gap-2 px-3 py-1"
                // What is cut off, or has no room at all, is read here.
                title={
                  row.line === undefined ? undefined : Object.values(aboutOf(row.line)).join('')
                }
                onClick={(event) => {
                  // The second click of a double click picks nothing: the rows have moved.
                  if (event.detail > 1) {
                    return;
                  }
                  // Another model with levels shows them now, for a level to be picked too.
                  const stay = row.line?.inUse !== true && levelsOf(row.line).length > 0;
                  pick(row, stay);
                  if (stay) {
                    setMoved(row.mark);
                    setLeveled(null);
                    search.current?.focus();
                  }
                }}
              >
                {row.line === undefined ? (
                  <span className="truncate pl-6">
                    Use the name "{row.id}"{typedFor === undefined ? '' : ` with ${typedFor.label}`}
                  </span>
                ) : (
                  <>
                    <span className="flex w-4 shrink-0 justify-center self-center">
                      {row.line.inUse === true && <Icon name="check" />}
                    </span>
                    {/* Never cut: models differ in the last letters of their names. */}
                    <span className="model-name min-w-0 wrap-anywhere">
                      {row.line.name ?? row.line.id}
                    </span>
                    {row.line.inUse === true && <span className="sr-only">, in use, </span>}
                    {/* The name of the key is a heading for the eye. The words say it of each model. */}
                    {groups.length > 0 && (
                      <span className="sr-only">
                        , of {groups[groupOf(row.line)]?.label ?? ''},{' '}
                      </span>
                    )}
                    <span
                      className={`${aboutOf(row.line).words === '' ? '' : 'says-why'} history-description min-w-0 flex-1 truncate text-[0.92em] text-[var(--vscode-descriptionForeground)]`}
                    >
                      {aboutOf(row.line).words}
                      <span className="model-id">{aboutOf(row.line).id}</span>
                    </span>
                    {levelsOf(row.line).length > 0 && (
                      <span className="sr-only">
                        , how much it thinks: {LEVEL_WORDS[levelOf(row.line, row.mark)].full}
                        {query === '' && ', the left and right arrow keys change it'}
                      </span>
                    )}
                    {/* The model in use has its levels in a line of their own. */}
                    {row.line.inUse !== true &&
                      levelsOf(row.line).length > 0 &&
                      (index === highlighted || levelOf(row.line, row.mark) !== 'default') && (
                        <span
                          aria-hidden="true"
                          className={`soft-word shrink-0 ${levelOf(row.line, row.mark) === 'default' ? 'is-default' : ''}`}
                        >
                          {LEVEL_WORDS[levelOf(row.line, row.mark)].word}
                        </span>
                      )}
                  </>
                )}
              </li>
              {row.line?.inUse === true && levelsOf(row.line).length > 0 && (
                <li role="presentation" className="level-room">
                  <LevelLine
                    levels={levelsOf(row.line)}
                    chosen={levelOf(row.line, row.mark)}
                    onPick={(level) => {
                      onPick(row.id, {
                        ...(row.line?.key === undefined ? {} : { key: row.line.key }),
                        level,
                      });
                    }}
                  />
                </li>
              )}
            </Fragment>
          ))}
          {heads(rows.length)}
        </ul>
        {apart > 0 && apart < items.length && typed === '' && (
          <button
            type="button"
            aria-expanded={all}
            aria-controls="model-rows"
            onClick={() => {
              setAll(!all);
              setMoved(null);
              search.current?.focus();
            }}
            className="text-button mx-1.5 mb-1.5 flex-none rounded-md px-1.5 py-1 text-left text-[0.92em] text-[var(--vscode-descriptionForeground)] hover:bg-[var(--vscode-toolbar-hoverBackground)]"
          >
            {all ? 'Fewer models' : `Older and other models (${String(apart)})`}
          </button>
        )}
      </div>
    </>
  );
}
