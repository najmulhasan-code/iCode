import { type ReactNode, useId, useState, useSyncExternalStore } from 'react';
import type { ChangesNote, DiscardQuestion } from '../../src/panelProtocol';
import type { BoxActions } from './boxes';
import { Pieces } from './boxes';
import { Icon, IconButton } from './controls';
import { linePieces } from './diffLines';
import type { ChatStore } from './store';
import { fileName } from './toolWords';

/** What is told of the files a reply changed. `named` are the first of them, before all is known of each. */
export interface Changed {
  readonly files: number;
  readonly named: readonly string[];
  readonly list?: readonly ChangedFile[];
  /** How many files the list leaves out. */
  readonly more?: number;
}

export interface ChangedFile {
  readonly path: string;
  /** The folder it is in, when the files are of more than one. */
  readonly folder?: string;
  readonly change: 'new' | 'edited' | 'deleted';
  /** Left out when it is not known, such as for a picture. */
  readonly lines?: { readonly added: number; readonly removed: number };
}

/** The lines changed in one file, in stretches that lie apart, or why they cannot be shown. */
export type LinesOfFile =
  | {
      readonly parts: readonly (readonly {
        readonly kind: 'context' | 'removed' | 'added';
        readonly text: string;
      }[])[];
      /** There are more than these. */
      readonly cut?: true;
    }
  | { readonly why: string };

/** The most changed lines that open in the chat. A longer change opens in the editor. */
const LINES_IN_PLACE = 20;

/**
 * What a reply changed in the files, at its end: each file with the lines
 * put in and taken away. A click shows the lines.
 */
export function ChangedFiles({
  changed,
  linesOf,
  onAsk,
  onOpen,
  actions,
}: {
  changed: Changed;
  /** The lines of a file by its place in the list: null while they are asked for. */
  linesOf: (file: number) => LinesOfFile | null | undefined;
  onAsk: (file: number) => void;
  /** Shows the change of a file in the editor, or of all of them when none is named. */
  onOpen: (file?: number) => void;
  actions: BoxActions;
}): ReactNode {
  const { list, named } = changed;
  const more = list === undefined ? changed.files - named.length : (changed.more ?? 0);
  return (
    <div className="box changed">
      <div className="box-head">
        <span className="box-title">
          <span className="verb file">What I changed</span>
        </span>
      </div>
      {list === undefined
        ? named.map((path) => (
            <div key={path} className="changed-row">
              <Path path={path} />
            </div>
          ))
        : list.map((file, at) => (
            <ChangedRow
              key={`${file.folder ?? ''}\n${file.path}`}
              file={file}
              lines={linesOf(at)}
              onAsk={() => {
                onAsk(at);
              }}
              onOpen={() => {
                onOpen(at);
              }}
              actions={actions}
            />
          ))}
      {more > 0 &&
        (list === undefined ? (
          <div className="changed-row box-count">{`${String(more)} more`}</div>
        ) : (
          <button
            type="button"
            className="changed-row more"
            onClick={() => {
              onOpen();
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
        <bdi dir="ltr">{path.slice(0, path.length - name.length)}</bdi>
      </span>
      <span className="path-name">{name}</span>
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
  lines: LinesOfFile | null | undefined;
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
                <button type="button" className="more changed-why" onClick={onOpen}>
                  the rest is in the editor
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}

const SIGNS = { context: '  ', removed: '\u2212 ', added: '+ ' } as const;

/**
 * What a reply changed in the files, in one line, with the way to discard
 * it: every file is put back as it was before the message. The person is
 * shown the files first, and nothing is put back before they say so.
 */
export function ChangesLine({
  changes,
  store,
}: {
  changes: ChangesNote;
  store: ChatStore;
}): ReactNode {
  // While a reply is written, the changes of earlier replies are not reviewed.
  const busy = useSyncExternalStore(store.subscribe, () => store.getState().pending !== null);
  const count = changes.files === 1 ? '1 file' : `${String(changes.files)} files`;
  const words =
    changes.state === 'discarded'
      ? `${count} changed, discarded`
      : changes.state === 'partly'
        ? `${count} changed, not all could be put back`
        : `${count} changed`;
  return (
    <div className="flex flex-col gap-0.5 text-[12px] text-[var(--vscode-descriptionForeground)]">
      <div className="flex items-center gap-1.5">
        <Icon name="diff" className="text-[12px]" />
        <span>{words}</span>
        {changes.state !== 'discarded' &&
          changes.final !== true &&
          changes.asking === undefined &&
          !busy && (
            // An icon with the word: an icon alone does not say this.
            <button
              type="button"
              title="Review: each file before this message beside what it is now"
              onClick={() => {
                store.review(changes.key);
              }}
              className="text-button flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-[var(--vscode-toolbar-hoverBackground)]"
            >
              <Icon name="diff-multiple" className="text-[12px]" />
              Review
            </button>
          )}
        {changes.state !== 'discarded' &&
          changes.final !== true &&
          changes.asking === undefined && (
            <IconButton
              label="Discard these changes: put the files back as they were before this message"
              icon="discard"
              onClick={() => {
                store.discard(changes.key);
              }}
            />
          )}
      </div>
      {changes.note !== undefined && <p className="whitespace-pre-wrap">{changes.note}</p>}
      {changes.asking !== undefined && (
        // A new question begins with the box unticked: a tick never carries over.
        <DiscardAsk
          key={[String(changes.key), ...changes.asking.sure, '', ...changes.asking.unsure].join(
            '\n',
          )}
          asking={changes.asking}
          onConfirm={(uncertain) => {
            store.confirmDiscard(changes.key, uncertain);
          }}
          onCancel={() => {
            store.cancelDiscard(changes.key);
          }}
        />
      )}
    </div>
  );
}

/** Paths of files, one to a line, and how many more there are than are named. */
function Paths({ paths, count }: { paths: readonly string[]; count: number }): ReactNode {
  return (
    <ul className="max-h-40 overflow-y-auto pl-4" dir="ltr">
      {paths.map((path, at) => (
        <li key={at}>{path}</li>
      ))}
      {count > paths.length && <li>and {String(count - paths.length)} more</li>}
    </ul>
  );
}

/**
 * The files that would be put back, before any is. Files that changed
 * while a command ran are put back only when the person ticks them: the
 * engine cannot tell their own work in such a file from the command's.
 */
function DiscardAsk({
  asking,
  onConfirm,
  onCancel,
}: {
  asking: DiscardQuestion;
  onConfirm: (uncertain: boolean) => void;
  onCancel: () => void;
}): ReactNode {
  const [uncertain, setUncertain] = useState(false);
  // The box is offered only when every file it stands for is named under it.
  const named = asking.unsure.length === asking.unsureCount;
  const files = (count: number): string => (count === 1 ? '1 file' : `${String(count)} files`);
  return (
    <div
      className="flex flex-col gap-1"
      role="group"
      aria-label="Put the files back as they were before this message?"
    >
      {asking.sureCount > 0 && (
        <>
          <span>Will be put back: {files(asking.sureCount)}</span>
          <Paths paths={asking.sure} count={asking.sureCount} />
        </>
      )}
      {asking.unsureCount > 0 && !named && (
        <span>
          {files(asking.unsureCount)} changed while a command ran. That is too many to name here, so
          they are left as they are.
        </span>
      )}
      {asking.unsureCount > 0 && named && (
        <>
          <label className="flex items-start gap-1.5">
            <input
              type="checkbox"
              checked={uncertain}
              onChange={(event) => {
                setUncertain(event.target.checked);
              }}
            />
            <span>
              Also put back {files(asking.unsureCount)} that changed while a command ran. If you
              saved one of them yourself in that time, your work in it is undone too.
            </span>
          </label>
          <Paths paths={asking.unsure} count={asking.unsureCount} />
        </>
      )}
      <div className="flex items-center gap-1">
        {(asking.sureCount > 0 || uncertain) && (
          <IconButton
            label="Put these files back"
            icon="check"
            onClick={() => {
              onConfirm(uncertain);
            }}
          />
        )}
        <IconButton label="Leave the files as they are" icon="close" onClick={onCancel} />
      </div>
    </div>
  );
}
