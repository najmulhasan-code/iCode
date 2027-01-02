import {
  type ReactNode,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type CodeLine,
  type CodeLines,
  codeOf,
  foundFiles,
  outputLines,
  shownText,
} from './boxLines';
import { type LinePiece, linePieces } from './diffLines';
import { type BackgroundFact, type Step, isInBackground } from '../chat/replyRows';
import { tinted } from './tint';
import {
  type StepState,
  aboutOf,
  commandRan,
  countOf,
  endedWell,
  endedWords,
  fileName,
  isFileStep,
  isLook,
  putBack,
  putBackCount,
  readCount,
  shortPath,
  stateOf,
  verbOf,
} from './toolWords';
import type { ToolNote } from '../../../src/chats/replyParts';

/** Text of a file or a command, with every character that would not be seen named by its number. */
export function Pieces({ pieces }: { pieces: readonly LinePiece[] }): ReactNode {
  return pieces.map((piece, at) =>
    piece.odd ? (
      <span key={at} className="odd" title="A character that is not seen">
        {piece.text}
      </span>
    ) : (
      piece.text
    ),
  );
}

/**
 * A line of a command. A word with a dash goes to the next line whole: broken
 * after the dash, as text is, it reads as another command.
 */
function CommandLine({ line }: { line: string }): ReactNode {
  return line.split(/(\s+)/).map((word, at) => {
    const pieces = <Pieces key={at} pieces={linePieces(word)} />;
    return word.includes('-') ? (
      <span key={at} className="dashed">
        {pieces}
      </span>
    ) : (
      pieces
    );
  });
}

/** What a box asks of the page around it. */
export interface BoxActions {
  /** Opens a file of the workspace in the editor. */
  readonly openFile: (path: string) => void;
  /**
   * The person opened or shut something: what they look at stays where it is,
   * and the end of the conversation is not followed for it.
   */
  readonly hold: () => void;
  /** Something folded above what is in sight: the page goes on from where it now stands. */
  readonly settle: () => void;
}

// ------------------------------------------------------------- parts of a box

/** The name of a file. A click opens it. */
function FileLink({
  path,
  shown,
  actions,
}: {
  path: string;
  shown: string;
  actions: BoxActions;
}): ReactNode {
  return (
    <button
      type="button"
      className="file-link"
      dir="ltr"
      title={path}
      onClick={() => {
        actions.openFile(path);
      }}
    >
      <Pieces pieces={linePieces(shown)} />
    </button>
  );
}

/** A path that gives up its beginning where there is little room, and never the name of the file. */
function PathRow({
  path,
  count,
  actions,
}: {
  path: string;
  count: string;
  actions: BoxActions;
}): ReactNode {
  const name = fileName(path);
  const front = path.slice(0, path.length - name.length);
  return (
    <div className="box-row">
      <button
        type="button"
        className="file-link path"
        dir="ltr"
        title={path}
        aria-label={path}
        onClick={() => {
          actions.openFile(path);
        }}
      >
        <span className="path-front">
          <bdi dir="ltr">
            <Pieces pieces={linePieces(front)} />
          </bdi>
        </span>
        <span className="path-name">
          <Pieces pieces={linePieces(name)} />
        </span>
      </button>
      <span className="box-count">{count}</span>
    </div>
  );
}

/** The rows a box shows of a list, before it only says how many more there are. */
const ROWS = 5;

/** The files of a box, a row for each. More than a few are shown once the person asks for them. */
function PathRows({
  rows,
  others = false,
  actions,
}: {
  rows: readonly { readonly path: string; readonly count: string }[];
  /** There were more than are known here. */
  others?: boolean;
  actions: BoxActions;
}): ReactNode {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, ROWS);
  const left = rows.length - shown.length;
  return (
    <>
      {shown.map(({ path, count }, at) => (
        <PathRow key={at} path={path} count={count} actions={actions} />
      ))}
      {left > 0 && (
        <button
          type="button"
          className="more"
          onClick={() => {
            actions.hold();
            setAll(true);
          }}
        >
          {others ? 'more' : `${String(left)} more`}
        </button>
      )}
      {left === 0 && others && <div className="box-count">and more</div>}
    </>
  );
}

/** The kind of work a verb is about, which gives it its colour. */
type Tone = 'look' | 'file' | 'tool' | 'memory';

/** The first line of a box: the verb in its colour, what it works on, and a count at the right. */
function Head({
  verb,
  tone,
  children,
  count,
}: {
  verb: string;
  tone: Tone | 'bad' | 'quiet';
  children?: ReactNode;
  count?: ReactNode;
}): ReactNode {
  return (
    <div className="box-head">
      <span className="box-title">
        <span className={`verb ${tone}`}>{verb}</span> {children}
      </span>
      {count !== undefined && <span className="box-count">{count}</span>}
    </div>
  );
}

/** The colour of a verb: what did not happen never has the colour of what did. */
function toneOf(state: StepState, tone: Tone): 'bad' | 'quiet' | Tone {
  return state === 'failed' ? 'bad' : state === 'not' || state === 'stopped' ? 'quiet' : tone;
}

/** Why something was not done, when the engine said more than that it was not. */
function Why({ note, state }: { note: ToolNote; state: StepState }): ReactNode {
  if ((state !== 'failed' && state !== 'not') || note.summary === undefined) {
    return null;
  }
  return <p className={`why ${state === 'failed' ? 'bad' : ''}`}>{note.summary}</p>;
}

// ------------------------------------------------------- searching and reading

/** How long what was found or read stays in sight once it is there. */
export const QUIET_AFTER_MS = 900;

/**
 * Whether a look is over for the person as well: a moment after it ended.
 * One of a reply that has ended, as in a chat opened again, is quiet at once.
 */
function useQuiet(going: boolean, live: boolean): boolean {
  // Many a look is over before it is first drawn, and is shown all the same.
  const [quiet, setQuiet] = useState(!live);
  useEffect(() => {
    if (going) {
      setQuiet(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setQuiet(true);
    }, QUIET_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [going]);
  return quiet && !going;
}

/** A box that is there while something is looked at, and one quiet line that keeps its names after. */
function LookBox({
  going,
  live,
  head,
  children,
}: {
  going: boolean;
  live: boolean;
  head: (quiet: boolean) => ReactNode;
  children: ReactNode;
}): ReactNode {
  const quiet = useQuiet(going, live);
  return (
    <div className={`box look ${quiet ? 'quiet' : ''}`}>
      {head(quiet)}
      <div className={`roll ${quiet ? '' : 'open'}`} inert={quiet}>
        <div>{children}</div>
      </div>
    </div>
  );
}

/** Files that were read one straight after another. */
export const Reads = memo(function Reads({
  steps,
  live,
  actions,
}: {
  steps: readonly Step[];
  live: boolean;
  actions: BoxActions;
}): ReactNode {
  const going = live && steps.some((step) => step.state === undefined);
  const files = steps.filter((step) => step.target !== undefined);
  return (
    <LookBox
      going={going}
      live={live}
      head={(quiet) => (
        <Head verb="Read" tone="look">
          {quiet
            ? files.map(({ call, target = '' }, at) => (
                <span key={call}>
                  {at > 0 && ', '}
                  <FileLink path={target} shown={shortPath(target)} actions={actions} />
                </span>
              ))
            : `${String(files.length)} ${files.length === 1 ? 'file' : 'files'}`}
        </Head>
      )}
    >
      <PathRows
        rows={files.map((step) => ({ path: step.target ?? '', count: readCount(step) }))}
        actions={actions}
      />
    </LookBox>
  );
});

/** A search, a list of files, or a look at a command in the background. */
function Look({
  note,
  state,
  live,
  fact,
  actions,
}: {
  note: ToolNote;
  state: StepState;
  live: boolean;
  fact: BackgroundFact | undefined;
  actions: BoxActions;
}): ReactNode {
  const output = note.name === 'command_output';
  const found = useMemo(() => foundFiles(note), [note]);
  const what = fact?.command ?? aboutOf(note);
  return (
    <LookBox
      going={state === 'going' || state === 'soon'}
      live={live}
      head={() => (
        <Head
          verb={verbOf(note, state === 'soon' ? 'going' : state)}
          tone="look"
          count={output ? note.summary : countOf(note)}
        >
          <span dir="ltr" className="what">
            <Pieces pieces={linePieces(what)} />
          </span>
        </Head>
      )}
    >
      {output
        ? outputLines(note.output ?? '')
            .lines.slice(-ROWS)
            .map((line, at) => (
              <div key={at} className="box-row out">
                {line}
              </div>
            ))
        : note.state !== undefined && (
            <PathRows
              rows={found.files.map(({ path, count }) => ({
                path,
                count: count === undefined ? '' : String(count),
              }))}
              others={found.others}
              actions={actions}
            />
          )}
    </LookBox>
  );
}

/** A step that did not come to anything: what it would have been, and why. It never goes quiet by itself. */
function NotDone({
  note,
  state,
  actions,
}: {
  note: ToolNote;
  state: StepState;
  actions: BoxActions;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  const file = note.name === 'read_file' || isFileStep(note);
  const what = aboutOf(note);
  const code = codeOf(note);
  const change = note.change?.change;
  return (
    <div
      className={`box ${state === 'failed' ? '' : 'quiet'} ${change === undefined ? '' : 'file'}`}
    >
      <Head
        verb={verbOf(note, state)}
        tone={toneOf(state, 'tool')}
        count={
          change !== undefined && (
            // What was not done can still be read, as when it was asked about.
            <button
              type="button"
              className="more"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => {
                actions.hold();
                setOpen(!open);
              }}
            >
              {plusMinus([note]) || 'change'}
            </button>
          )
        }
      >
        {file && note.target !== undefined ? (
          <FileLink path={what} shown={fileName(what)} actions={actions} />
        ) : (
          <span dir="ltr" className="what">
            <Pieces pieces={linePieces(what)} />
          </span>
        )}
      </Head>
      <Why note={note} state={state} />
      {change !== undefined && code !== undefined && (
        <div id={id}>{open && <WholeChange code={code} label={`Change to ${change.path}`} />}</div>
      )}
    </div>
  );
}

// --------------------------------------------------------------------- files

/** How many lines of a file are in sight while it is written, and once it is done. */
const LINES_LIVE = 11;
const LINES_DONE = 5;
/** The most lines of a file that open in place. */
const LINES_OPEN = 20;
/** How many lines are drawn at once, however long a file is. */
const DRAWN = 400;

const SIGNS = { plain: undefined, gap: undefined, removed: '\u2212 ', added: '+ ' } as const;

/** One line of a file. Drawn again only when it says something else. */
const CodeRow = memo(function CodeRow({
  kind,
  text,
  path,
  signed,
  caret,
}: {
  kind: CodeLine['kind'];
  text: string;
  path: string;
  /** Whether the lines around it are marked as added or removed. */
  signed: boolean;
  /** The model writes here. */
  caret: boolean;
}): ReactNode {
  const words = shownText(text);
  return (
    <div className={`code-line ${kind}`}>
      {signed && <span>{SIGNS[kind] ?? '  '}</span>}
      {kind === 'plain' ? (
        tinted(words, path).map((piece, at) =>
          piece.odd ? (
            <Pieces key={at} pieces={[piece]} />
          ) : (
            <span key={at} className={piece.tint}>
              {piece.text}
            </span>
          ),
        )
      ) : (
        <Pieces pieces={linePieces(words)} />
      )}
      {caret && <span className="caret" aria-hidden="true" />}
    </div>
  );
});

/**
 * The lines of a file, the last of them in sight: up to `LINES_LIVE` while
 * they are written, and `LINES_DONE` once they are there. It always holds
 * whole lines, and its height changes slowly, so nothing around it jumps.
 */
function Code({
  code,
  path,
  going,
  open,
}: {
  code: CodeLines;
  path: string;
  going: boolean;
  open: boolean;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const { from, lines } = code;
  const height = Math.min(lines.length, going ? LINES_LIVE : open ? LINES_OPEN : LINES_DONE);
  const start = Math.max(0, lines.length - (open ? DRAWN : going ? LINES_LIVE * 2 : height));
  const signed = lines.some((line) => line.kind !== 'plain');
  useLayoutEffect(() => {
    if (box.current !== null) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [open, lines]);
  return (
    <div className="code">
      <div
        ref={box}
        className={`code-window ${open ? 'open' : ''}`}
        style={{ height: `${String(height)}lh` }}
        role="group"
        aria-label={going ? 'What is being written' : 'What was written'}
        aria-live="off"
        dir="ltr"
        tabIndex={0}
      >
        <div className="code-lines">
          {start > 0 && open && (
            <div className="code-line">{`${String(start)} lines above, open the file to see them`}</div>
          )}
          {lines.slice(start).map((line, at) => (
            <CodeRow
              key={from + start + at}
              {...line}
              path={path}
              signed={signed}
              caret={going && start + at === lines.length - 1}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/** A file that is written or changed, with its lines as they come. */
function FileBox({
  note,
  state,
  actions,
}: {
  note: ToolNote;
  state: StepState;
  actions: BoxActions;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  const going = state === 'going' || state === 'soon';
  const code = useMemo(() => codeOf(note), [note]);
  const path = note.target ?? note.change?.change.path ?? '';
  const count = code?.lines.length ?? 0;
  const lines = `${String(count)} ${count === 1 ? 'line' : 'lines'}`;
  // Of a file being written, the engine tells how many lines there are so far.
  const written =
    note.name === 'create_file'
      ? going && note.lines !== undefined
        ? `${String(note.lines)} ${note.lines === 1 ? 'line' : 'lines'}`
        : code === undefined
          ? note.summary
          : lines
      : undefined;
  return (
    <div className="box file">
      <Head
        verb={verbOf(note, state)}
        tone="file"
        count={
          !going && count > LINES_DONE ? (
            // What is out of sight can be seen here, without leaving the chat.
            <button
              type="button"
              className="more"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => {
                actions.hold();
                setOpen(!open);
              }}
            >
              {(note.name === 'edit_file' && plusMinus([note])) || lines}
            </button>
          ) : (
            written
          )
        }
      >
        {path === '' ? (
          aboutOf(note)
        ) : (
          <FileLink path={path} shown={fileName(path)} actions={actions} />
        )}
      </Head>
      <div id={id}>
        {code !== undefined && count > 0 && (
          <Code code={code} path={path} going={going} open={open} />
        )}
      </div>
    </div>
  );
}

/** How many lines a change puts in and takes away, where that is known. */
function plusMinus(notes: readonly ToolNote[]): string {
  if (notes.some((note) => note.change === undefined)) {
    return '';
  }
  const sum = (of: 'added' | 'removed'): number =>
    notes.reduce((count, { change }) => {
      const places = change === undefined ? [] : [change.change, ...(change.change.more ?? [])];
      return places.reduce((lines, place) => lines + place[of].length, count);
    }, 0);
  return [
    ...(sum('added') > 0 ? [`+${String(sum('added'))}`] : []),
    ...(sum('removed') > 0 ? [`\u2212${String(sum('removed'))}`] : []),
  ].join(' ');
}

/** Many files that were changed one straight after another. */
export const Files = memo(function Files({
  steps,
  actions,
}: {
  steps: readonly Step[];
  actions: BoxActions;
}): ReactNode {
  // A file can be changed more than once.
  const byPath = new Map<string, Step[]>();
  for (const step of steps) {
    const path = step.target ?? '';
    byPath.set(path, [...(byPath.get(path) ?? []), step]);
  }
  return (
    <div className="box">
      <Head
        verb={steps.every((step) => step.name === 'create_file') ? 'Wrote' : 'Edited'}
        tone="file"
        count={plusMinus(steps)}
      >
        {`${String(byPath.size)} ${byPath.size === 1 ? 'file' : 'files'}`}
      </Head>
      <PathRows
        rows={[...byPath].map(([path, own]) => ({ path, count: plusMinus(own) }))}
        actions={actions}
      />
    </div>
  );
});

/** What the person should know of a change before they agree, each on a line of its own. */
function changeHints({
  undoable,
  guarded,
  left = 0,
}: NonNullable<ToolNote['change']>['change']): readonly string[] {
  return [
    ...(left === 0
      ? []
      : [
          `${String(left)} more ${left === 1 ? 'edit does' : 'edits do'} not fit this file, and ${left === 1 ? 'is' : 'are'} not made.`,
        ]),
    ...(undoable ? [] : ["iCode can't undo this change."]),
    ...(guarded ? ['This file can make code run on your computer or guide later chats.'] : []),
  ];
}

/** All of a change, each line whole, with every character that would not be seen named. */
function WholeChange({ code, label }: { code: CodeLines; label: string }): ReactNode {
  return (
    <div className="code">
      <div className="code-whole" role="group" aria-label={label} dir="ltr" tabIndex={0}>
        {code.lines.map((line, at) => (
          <div key={at} className={`code-line ${line.kind}`}>
            <span>{SIGNS[line.kind] ?? '  '}</span>
            <Pieces pieces={linePieces(line.text)} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The change the person is asked about: all of it, before they answer. */
function AskedChange({
  note,
  state,
  actions,
}: {
  note: ToolNote;
  state: StepState;
  actions: BoxActions;
}): ReactNode {
  const code = codeOf(note);
  const change = note.change?.change;
  if (code === undefined || change === undefined) {
    return null;
  }
  return (
    <div className="box file">
      <Head
        verb={verbOf(note, state)}
        tone="file"
        count={
          change.kind !== 'edit'
            ? undefined
            : change.more === undefined
              ? `line ${String(change.line)}`
              : plusMinus([note])
        }
      >
        <FileLink path={change.path} shown={change.path} actions={actions} />
      </Head>
      <WholeChange code={code} label={`Change to ${change.path}`} />
      {state === 'asked' &&
        changeHints(change).map((hint) => (
          <p key={hint} className="why">
            {hint}
          </p>
        ))}
    </div>
  );
}

// ------------------------------------------------------------------ commands

/** The most lines of what a command wrote that are in sight. */
const OUTPUT_LINES = 8;

/** What the person should know of a command that does not end with the reply. */
export const BACKGROUND_HINT =
  'It keeps running after this reply, until it is stopped or this chat is closed.';

/** The most lines of a command that are sure to be in sight at once. */
const COMMAND_LINES = 12;

/** How a command stands, in words, when its output alone would not say it. */
function standOf(
  note: ToolNote,
  state: StepState,
  fact: BackgroundFact | undefined,
): { readonly words: string; readonly bad: boolean } | undefined {
  const { summary } = note;
  switch (state) {
    case 'failed':
      return commandRan(note)
        ? { words: `failed${summary === undefined ? '' : `, ${summary}`}`, bad: true }
        : { words: `not run${summary === undefined ? '' : `: ${summary}`}`, bad: true };
    case 'not':
      return { words: `not run${summary === undefined ? '' : `: ${summary}`}`, bad: false };
    case 'stopped':
      return { words: 'stopped', bad: false };
    case 'asked':
      return note.command?.background === true ? { words: BACKGROUND_HINT, bad: false } : undefined;
    case 'done':
      if (!isInBackground(note)) {
        return undefined;
      }
      return fact?.ended === undefined
        ? { words: 'started in the background', bad: false }
        : {
            words: `ran in the background, ${fact.ended}`,
            bad: !fact.ended.startsWith('stopped') && !endedWell(fact.ended),
          };
    default:
      return undefined;
  }
}

/**
 * A command as it was typed, and what it wrote. While it runs, and when it
 * failed, its last lines are in sight. Once it passed only the last one stays.
 * The rest opens at the command.
 */
function CommandBox({
  note,
  state,
  fact,
  actions,
}: {
  note: ToolNote;
  state: StepState;
  fact: BackgroundFact | undefined;
  actions: BoxActions;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  // As it was typed: never words in its place.
  const command = note.command?.command ?? note.target ?? '';
  // Before its end, output is only the last of it. Without an end it is not known to be all.
  const told = note.state !== undefined || state === 'going';
  const { lines, whole } = useMemo(
    () => (told ? outputLines(note.output ?? '') : { lines: [], whole: true }),
    [note.output, told],
  );
  const passed = state === 'done' && !isInBackground(note);
  const seen = open ? lines.length : passed ? 1 : OUTPUT_LINES;
  const above = Math.max(0, lines.length - seen);
  const stand = standOf(note, state, fact);
  const ended = note.state !== undefined;
  const hidden = ended && lines.length > (passed ? 1 : OUTPUT_LINES);
  const count = whole ? `${String(lines.length)} lines` : 'more';
  const typed = command.split('\n');
  const toggle = (): void => {
    actions.hold();
    setOpen(!open);
  };
  return (
    <div className={`box terminal ${state === 'asked' ? 'asked' : ''}`}>
      <div className="command-head">
        <span className="typed">
          <span className="prompt" aria-hidden="true">
            $
          </span>
          <span className="command" role="group" aria-label="Command" dir="ltr">
            {typed.map((line, at) => (
              <span key={at} className="command-line">
                <CommandLine line={line} />
              </span>
            ))}
          </span>
        </span>
        {hidden && (passed || open) && (
          // Beside the command and not around it, so its text can be marked and copied.
          <button
            type="button"
            className="more"
            aria-label={open ? 'less' : count}
            aria-expanded={open}
            aria-controls={id}
            data-other={open ? count : 'less'}
            onClick={toggle}
          >
            {open ? 'less' : count}
          </button>
        )}
      </div>
      <div
        id={id}
        className="output empty:hidden"
        {...(lines.length === 0
          ? {}
          : { role: 'group', 'aria-label': 'Output of the command', 'aria-live': 'off' })}
        dir="ltr"
      >
        {ended && !passed && above > 0 && whole && (
          <button type="button" className="more" onClick={toggle}>
            {`${String(above)} ${above === 1 ? 'line' : 'lines'} above`}
          </button>
        )}
        {ended && !passed && above > 0 && !whole && (
          // How many were left out by the engine is not known.
          <button type="button" className="more" onClick={toggle}>
            more above
          </button>
        )}
        {lines.slice(above).map((line, at) => (
          <div key={above + at}>{line === '' ? '\u00a0' : line}</div>
        ))}
      </div>
      {state === 'asked' && typed.length > COMMAND_LINES && (
        // A yes is about all of it, also what is out of sight.
        <div className="stand">{`The command has ${String(typed.length)} lines.`}</div>
      )}
      {passed && <span className="sr-only">passed</span>}
      {stand !== undefined && (
        <div className={`stand ${stand.bad ? 'bad' : ''}`}>{stand.words}</div>
      )}
    </div>
  );
}

// ------------------------------------------------------- going back to before

/**
 * Files put back to what they held before a reply. While the person is asked
 * they are all named, each on a line of its own, since that is what a yes is
 * about.
 */
function UndoBox({
  note,
  state,
  actions,
}: {
  note: ToolNote;
  state: StepState;
  actions: BoxActions;
}): ReactNode {
  // The first line says to where, and the others are the files.
  const [to = '', ...told] = note.command?.command.split('\n') ?? [];
  // The last line can say how many there are besides those it names.
  const others = /^and \d+ more$/.exec(told.at(-1) ?? '')?.[0];
  const named = others === undefined ? told : told.slice(0, -1);
  // Of files put back only in part, which ones they were is not known here.
  const files =
    state === 'done' && (others !== undefined || putBackCount(note) !== named.length) ? [] : named;
  const words = verbOf(note, state);
  if (files.length === 0) {
    return (
      <div className={`box ${state === 'failed' ? '' : 'quiet'}`}>
        <Head verb={words} tone={putBack(note) ? 'file' : toneOf(state, 'look')} />
        <Why note={note} state={state} />
      </div>
    );
  }
  return (
    <div className="box">
      <Head verb={words} tone={toneOf(state, 'file')} />
      <Why note={note} state={state} />
      {(state === 'asked' || state === 'reading') && (
        <div className="box-count">
          <Pieces pieces={linePieces(to)} />
        </div>
      )}
      <div role="group" aria-label="Files" dir="ltr">
        {state === 'asked' || state === 'reading' ? (
          files.map((file, at) => (
            <div key={at} className="whole-path">
              <Pieces pieces={linePieces(file)} />
            </div>
          ))
        ) : (
          <PathRows rows={files.map((path) => ({ path, count: '' }))} actions={actions} />
        )}
        {others !== undefined && <div className="box-count">{others}</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ any other tool

/** A tool without a box of its own: its name, what went in and what came out. */
function ToolBox({ note, state }: { note: ToolNote; state: StepState }): ReactNode {
  const out = note.output ?? note.summary;
  return (
    <div className="box">
      <Head verb={verbOf(note, state)} tone={toneOf(state, 'tool')}>
        {note.name}
      </Head>
      {(note.target !== undefined || out !== undefined) && (
        <dl className="in-out">
          {note.target !== undefined && (
            <>
              <dt>in</dt>
              <dd>{note.target}</dd>
            </>
          )}
          {out !== undefined && (
            <>
              <dt>out</dt>
              <dd className={state === 'failed' ? 'bad' : undefined}>{plain(out)}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}

const plain = (text: string): string => outputLines(text).lines.join('\n');

// ------------------------------------------------------------------- the box

/**
 * One tool request in its box. Which box is chosen by the tool and by how the
 * request stands, never by what the work is about.
 */
export const StepBox = memo(function StepBox({
  note,
  live,
  fact,
  actions,
}: {
  note: Step;
  live: boolean;
  fact: BackgroundFact | undefined;
  actions: BoxActions;
}): ReactNode {
  const state = stateOf(note, live);
  if (note.name === 'run_command') {
    return <CommandBox note={note} state={state} fact={fact} actions={actions} />;
  }
  if (note.name === 'undo_changes') {
    return <UndoBox note={note} state={state} actions={actions} />;
  }
  if (note.name === 'shorten_chat') {
    return (
      <div className="box quiet">
        <Head verb={verbOf(note, state)} tone={toneOf(state, 'memory')} />
        <Why note={note} state={state} />
      </div>
    );
  }
  if (note.change !== undefined && (state === 'asked' || state === 'reading')) {
    return <AskedChange note={note} state={state} actions={actions} />;
  }
  if (isLook(note)) {
    return state === 'going' || state === 'soon' || state === 'done' ? (
      <Look note={note} state={state} live={live} fact={fact} actions={actions} />
    ) : (
      <NotDone note={note} state={state} actions={actions} />
    );
  }
  if (isFileStep(note)) {
    return state === 'going' || state === 'soon' || state === 'done' ? (
      <FileBox note={note} state={state} actions={actions} />
    ) : (
      <NotDone note={note} state={state} actions={actions} />
    );
  }
  if (note.name === 'stop_command' && state !== 'failed') {
    // One that was over already was not stopped by this: how it ended is said.
    const over = state === 'done' && note.summary !== undefined && note.summary !== 'was stopped';
    return (
      <div className="box quiet">
        <Head
          verb={over ? 'Checked on' : verbOf(note, state)}
          tone="tool"
          count={over ? endedWords(note.summary ?? '') : undefined}
        >
          <span dir="ltr" className="what">
            <Pieces pieces={linePieces(fact?.command ?? aboutOf(note))} />
          </span>
        </Head>
      </div>
    );
  }
  return <ToolBox note={note} state={state} />;
});
