import { type ReactNode, useId, useState, useSyncExternalStore } from 'react';
import type { BoxActions } from './boxes';
import { Pieces } from './boxes';
import { linePieces } from './diffLines';
import { type ChatStore, linesKey } from '../store';
import { fileName } from './toolWords';
import type { ChangedFile, ChangedLines, ChangesNote } from '../../../src/changes/shownChanges';

/** The most changed lines that open in the chat. A longer change opens in the editor. */
const LINES_IN_PLACE = 20;

/** With more files than these the list takes longer to open, so that it does not rush by. */
const MANY = 12;

/**
 * The files that changed while a reply was written, at its end: each with the
 * lines put in and taken away. A click shows the lines. The person may have
 * saved some of them in that time, so the box does not say whose they are.
 */
export function ChangedFiles({
  changes,
  store,
  actions,
}: {
  changes: ChangesNote;
  store: ChatStore;
  actions: BoxActions;
}): ReactNode {
  const known = useSyncExternalStore(store.subscribe, () => store.getState().changedLines);
  // Until the engine has said what became of each file, the names are all there is to show.
  const { key, list: told, named, files } = changes;
  const list = key === undefined ? undefined : told;
  const more = list === undefined ? files - named.length : (changes.more ?? 0);
  const row = (file: ChangedFile, at: number): ReactNode => (
    <ChangedRow
      key={`${file.folder ?? ''}\n${file.path}`}
      file={file}
      lines={key === undefined ? undefined : known[linesKey(key, at)]}
      onAsk={() => {
        if (key !== undefined) {
          store.askLines(key, at);
        }
      }}
      onOpen={() => {
        if (key !== undefined) {
          store.openChange(key, at);
        }
      }}
      actions={actions}
    />
  );
  const rows = list?.map(row) ?? [];
  return (
    <div className="box changed">
      <div className="box-head">
        <span className="box-title">
          <span className="verb file">Changed</span>{' '}
          {files === 1 ? '1 file' : `${String(files)} files`}
        </span>
      </div>
      {list === undefined
        ? named.map((path) => (
            <div key={path} className="changed-row">
              <Path path={path} />
            </div>
          ))
        : rows.slice(0, named.length)}
      {/* They are known a moment after the box is there. The row that said how many more there are can stay. */}
      {rows.length > named.length && (
        <div
          className={`comes-in ${more > 0 ? '' : 'from-row'} ${rows.length > MANY ? 'many' : ''}`}
        >
          {rows.slice(named.length)}
        </div>
      )}
      {more > 0 &&
        (list === undefined ? (
          <div className="changed-row box-count">{`${String(more)} more`}</div>
        ) : (
          <button
            type="button"
            className="changed-row more"
            onClick={() => {
              if (key !== undefined) {
                store.openChange(key);
              }
            }}
          >
            {`${String(more)} more`}
          </button>
        ))}
    </div>
  );
}

/** A path that loses its front where there is no room, and never its name. */
function Path({ path }: { path: string }): ReactNode {
  const name = fileName(path);
  return (
    <span className="path" dir="ltr">
      <span className="path-front">
        <bdi dir="ltr">
          <Pieces pieces={linePieces(path.slice(0, path.length - name.length))} />
        </bdi>
      </span>
      <span className="path-name">
        <Pieces pieces={linePieces(name)} />
      </span>
    </span>
  );
}

function ChangedRow({
  file,
  lines,
  onAsk,
  onOpen,
  actions,
}: {
  file: ChangedFile;
  lines: ChangedLines | null | undefined;
  onAsk: () => void;
  onOpen: () => void;
  actions: BoxActions;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { path, folder, change, lines: count } = file;
  const { added = 0, removed = 0 } = count ?? {};
  // How long a change is decides where it opens. One of unknown length is not text to show here.
  const inPlace = count !== undefined && added + removed <= LINES_IN_PLACE;
  const words = [
    ...(change === 'edited' ? [] : [change]),
    [
      ...(added > 0 ? [`+${String(added)}`] : []),
      ...(removed > 0 ? [`\u2212${String(removed)}`] : []),
    ].join(' '),
  ].filter((one) => one !== '');
  return (
    <>
      <button
        type="button"
        className="changed-row"
        {...(inPlace ? { 'aria-expanded': open, 'aria-controls': id } : {})}
        onClick={() => {
          if (!inPlace) {
            onOpen();
            return;
          }
          actions.hold();
          if (!open) {
            onAsk();
          }
          setOpen(!open);
        }}
      >
        <Path path={folder === undefined ? path : `${folder}/${path}`} />
        <span className="box-count">{words.join(', ')}</span>
      </button>
      {inPlace && (
        <div id={id} className="empty:hidden">
          {open && lines != null && 'why' in lines && <p className="changed-why">{lines.why}</p>}
          {open && lines != null && 'parts' in lines && (
            <div className="code">
              <div className="code-whole sideways" dir="ltr" tabIndex={0}>
                {lines.parts.map((part, place) => (
                  <div key={place} className="code-part">
                    {part.map((line, at) => (
                      <div
                        key={at}
                        className={`code-line ${line.kind === 'context' ? 'plain' : line.kind}`}
                      >
                        <span>{SIGNS[line.kind]}</span>
                        <Pieces pieces={linePieces(line.text)} />
                      </div>
                    ))}
                  </div>
                ))}
              </div>
              {lines.cut === true && (
                <p className="changed-why">
                  {lines.parts.some((part) => part.length > 0)
                    ? 'There is more than fits here. '
                    : 'The changed lines are too long to show here. '}
                  <button type="button" className="more" onClick={onOpen}>
                    Open in the editor
                  </button>
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

const SIGNS = { context: '  ', removed: '\u2212 ', added: '+ ' } as const;
