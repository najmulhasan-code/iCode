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
import type { ToolNote } from '../../src/panelProtocol';
import { BOX_LINES, type BoxBody, type BoxLine as Line, bodyOf, shownText } from './boxLines';
import { type LinePiece, linePieces } from './diffLines';
import type { BackgroundFacts, Step } from './replyBlocks';
import { isGoing } from './replyBlocks';
import { formatElapsed } from './timing';
import { type BoxHead, boxHead, isLook, pathEnds } from './toolWords';

/** Text of a file or a command, with every character that would not be seen named by its number. */
export function Pieces({ pieces }: { pieces: readonly LinePiece[] }): ReactNode {
  return pieces.map((piece, at) =>
    piece.odd ? (
      <span key={at} className="diff-odd" title="A character that is not seen">
        {piece.text}
      </span>
    ) : (
      piece.text
    ),
  );
}

// ------------------------------------------------------------ what is in a box

const SIGNS = { plain: undefined, removed: '-', added: '+' } as const;

/** One line of a file, a change or a search. Drawn again only when it says something else. */
const Row = memo(function Row({
  kind,
  text,
  number,
  signed,
  top,
}: {
  kind: Line['kind'];
  text: string;
  number?: number | undefined;
  /** Whether the lines around it are marked as added or removed. */
  signed: boolean;
  /** Its place, for a line that others move under. */
  top?: number;
}): ReactNode {
  return (
    <div
      className={`box-line ${kind}`}
      {...(top === undefined ? {} : { style: { top: `calc(${String(top)} * 1lh)` } })}
    >
      {number !== undefined && (
        <span className="box-number" aria-hidden="true">
          {number}
        </span>
      )}
      {signed && <span className="box-sign">{SIGNS[kind] ?? ' '}</span>}
      <Pieces pieces={linePieces(shownText(text))} />
    </div>
  );
});

/**
 * A file while the model writes it: its last lines, which move up as more
 * come. Each line has a place of its own and only the window moves over
 * them, so nothing that is already there is drawn again. It is not read out
 * as it moves: the head of the box is.
 */
function Writing({ body }: { body: Extract<BoxBody, { kind: 'writing' }> }): ReactNode {
  const { from: first, lines, numbered } = body;
  const end = first + lines.length;
  // Where the lines began when the box opened: until there are more than
  // fit, it grows with them.
  const [from] = useState(first);
  const height = Math.min(BOX_LINES, end - Math.min(from, first));
  return (
    <div
      className="box-writing"
      role="group"
      aria-label="What is being written"
      aria-live="off"
      dir="ltr"
    >
      <div className="box-window" style={{ height: `${String(height)}lh` }}>
        <div
          className="box-moving"
          style={{ transform: `translateY(calc(${String(height - end)} * 1lh))` }}
        >
          {lines.map((text, index) => (
            <Row
              key={first + index}
              top={first + index}
              kind="plain"
              text={text}
              number={numbered ? first + index : undefined}
              signed={false}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/** How many lines are drawn at first, and with each time the person scrolls past them. */
const DRAWN = 200;

/** Lines that are all there, a few at once: the first of them, or with `end` the last. */
function Lines({ body }: { body: Extract<BoxBody, { kind: 'lines' }> }): ReactNode {
  const { label, lines, end } = body;
  const box = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(DRAWN);
  const from = end ? Math.max(0, lines.length - drawn) : 0;
  // How far the view is from the end, which lines put in before it do not change.
  const below = useRef(0);
  useLayoutEffect(() => {
    const element = box.current;
    if (end && element !== null) {
      element.scrollTop = element.scrollHeight - below.current;
    }
  }, [end, lines, from]);
  const signed = lines.some((line) => line.kind !== 'plain');
  const digits = String(lines.findLast((line) => line.number !== undefined)?.number ?? '').length;
  return (
    <div
      ref={box}
      className="box-lines"
      role="group"
      aria-label={label}
      dir="ltr"
      tabIndex={0}
      onScroll={({ currentTarget: element }) => {
        below.current = element.scrollHeight - element.scrollTop;
        const near = end
          ? element.scrollTop < element.clientHeight
          : below.current < 2 * element.clientHeight;
        if (near && drawn < lines.length) {
          setDrawn(drawn + DRAWN);
        }
      }}
    >
      <div className="box-rows" style={{ '--digits': `${String(digits)}ch` } as object}>
        {lines.slice(from, from + drawn).map((line, index) => (
          <Row key={from + index} {...line} signed={signed} />
        ))}
      </div>
    </div>
  );
}

/** What a command wrote. Its end stays in sight until the person moves up in it. */
function Output({ text }: { text: string }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && following.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [text]);
  return (
    <div
      ref={box}
      className="box-lines"
      role="group"
      aria-label="Output of the command"
      aria-live="off"
      dir="ltr"
      tabIndex={0}
      onScroll={({ currentTarget: element }) => {
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 4;
      }}
    >
      <pre className="box-rows">{text}</pre>
    </div>
  );
}

/** The whole command, each line of it on a line of its own. */
function WholeCommand({ command }: { command: string }): ReactNode {
  return (
    <div className="box-command" role="group" aria-label="Command" dir="ltr" tabIndex={0}>
      {command.split('\n').map((line, index) => (
        <div key={index} className="box-command-line">
          <Pieces pieces={linePieces(line)} />
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------- the box

/** The longest command that is whole in the head of its box. A longer one is whole under it. */
const HEAD_COMMAND_CHARS = 48;

const PATHS: ReadonlySet<string> = new Set(['read_file', 'edit_file', 'create_file']);

/** The path a step works on, or nothing. */
export function pathOf(note: ToolNote): string | undefined {
  return PATHS.has(note.name) ? note.target : undefined;
}

/** What the person should know of a command that does not end with the reply. */
export const BACKGROUND_HINT =
  'It keeps running after this reply, until it is stopped or this chat is closed.';

/** What a step works on: a path keeps the end that tells it from the others. */
function What({
  what,
  paths,
  cut,
  asked,
}: {
  what: string;
  /** The paths of the reply, when this is one of them. */
  paths?: readonly string[] | undefined;
  cut: boolean;
  /** It is the whole command the person is asked about. */
  asked: boolean;
}): ReactNode {
  if (paths !== undefined) {
    const [front, end] = pathEnds(what, paths);
    return (
      <span className="box-what path" dir="ltr" title={what}>
        <span className="box-front">
          <Pieces pieces={linePieces(front)} />
        </span>
        <span className="box-tail">
          <Pieces pieces={linePieces(end)} />
        </span>
      </span>
    );
  }
  const [line = ''] = what.split('\n');
  return (
    <span
      className={`box-what ${cut ? 'cut' : ''}`}
      dir="ltr"
      title={what}
      {...(asked ? { role: 'group', 'aria-label': 'Command' } : {})}
    >
      <Pieces pieces={linePieces(cut ? line : what)} />
    </span>
  );
}

/**
 * One tool request in its box: a head that says what it is, what it works on
 * and how it stands, and under it the work itself. While it goes on it is
 * open. What only looked shuts once something comes after it; what changed
 * or ran something stays open. The person opens and shuts it at its head, and
 * it stays as they left it.
 */
export const StepRow = memo(function StepRow({
  note,
  live,
  asked,
  shell,
  command: about,
  ended,
  paths,
  latest,
  clock,
  chosen,
  onToggle,
  change,
}: {
  note: ToolNote;
  live: boolean;
  asked: boolean;
  shell: string | null;
  /** The command in the background that the request is about. */
  command?: string | undefined;
  ended?: string | undefined;
  paths: readonly string[];
  /** Nothing came after it yet. */
  latest: boolean;
  /** Whether it is known when it began. */
  clock: boolean;
  /** What the person chose, once they opened or shut it. */
  chosen: boolean | undefined;
  onToggle: (call: number, open: boolean) => void;
  /** The change the person is asked about, with its answers. */
  change?: ReactNode;
}): ReactNode {
  const id = useId();
  const head = boxHead(note, { live, asked, shell, command: about, ended });
  // Of a request whose end was never told, what it got so far is not all it got.
  const told = live || note.state !== undefined;
  const body = useMemo(() => (told ? bodyOf(note) : undefined), [note, told]);
  const asking = head.kind === 'waiting';
  const command = note.name === 'run_command' || note.command !== undefined ? head.what : undefined;
  const long =
    command !== undefined && (command.length > HEAD_COMMAND_CHARS || command.includes('\n'));
  const hint = asking && note.command?.background === true;
  const has =
    long || body !== undefined || head.reason !== undefined || hint || change !== undefined;
  // A change that was not made is not shown as if it were, unless the person looks.
  const made = note.change === undefined || note.state === undefined || note.state === 'succeeded';
  const byItself = isLook(note) ? latest : made || head.reason !== undefined;
  const open = has && (asking || (chosen ?? byItself));
  const inside = (
    <>
      <span className="box-word">{head.word}</span>{' '}
      <What
        what={head.what}
        paths={pathOf(note) === undefined ? undefined : paths}
        cut={long || (command === undefined && !asking)}
        asked={asking && command !== undefined && !long}
      />{' '}
      <End head={head} clock={clock} reading={note.command?.reading === true} />
    </>
  );
  return (
    <div className={`box-step ${head.kind}`}>
      {has && !asking ? (
        <button
          type="button"
          className="box-head"
          // Said whole: a path is drawn in two parts, and would be read as two.
          aria-label={`${head.word} ${head.what.slice(0, 200)}, ${head.end}`}
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            onToggle(note.call, !open);
          }}
        >
          {inside}
        </button>
      ) : (
        <div className="box-head">{inside}</div>
      )}
      {has && (
        // Always in the page, so the head names a part that exists.
        <div id={id} className="box-body empty:hidden">
          {open && (
            <>
              {long && <WholeCommand command={command} />}
              {head.reason !== undefined && <p className="box-note">{head.reason}</p>}
              {change}
              {change === undefined && body?.kind === 'writing' && <Writing body={body} />}
              {change === undefined && body?.kind === 'lines' && <Lines body={body} />}
              {change === undefined && body?.kind === 'output' && <Output text={body.text} />}
              {hint && <p className="box-note">{BACKGROUND_HINT}</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
});

function End({
  head,
  clock,
  reading,
}: {
  head: BoxHead;
  clock: boolean;
  reading: boolean;
}): ReactNode {
  const working = head.kind === 'working';
  return (
    <span className="box-end">
      <span className={working ? 'shimmer' : undefined}>{head.end}</span>
      {working && clock && (
        // How long an answer was read is not how long the command runs.
        <Clock key={reading ? 'reading' : 'work'} />
      )}
    </span>
  );
}

/** How many looks one box shows at once, once they are shut. */
const LOOKS_SEEN = 8;

/**
 * A box with one step, or with several that only looked, a line for each.
 * With many of them the box keeps its height and follows its end, so that a
 * long look around does not push the rest away.
 */
export function StepsBox({
  steps,
  live,
  latest,
  asked,
  shell,
  facts,
  paths,
  known,
  chosen,
  onToggle,
  change,
}: {
  steps: readonly Step[];
  live: boolean;
  /** Nothing came after it yet. */
  latest: boolean;
  /** The request the person is asked about now. */
  asked: number | undefined;
  shell: string | null;
  facts: BackgroundFacts;
  paths: readonly string[];
  /** Whether it was there when the reply was first drawn: how long it goes on is not known. */
  known: (call: number) => boolean;
  chosen: ReadonlyMap<number, boolean>;
  onToggle: (call: number, open: boolean) => void;
  change: (step: Step) => ReactNode;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const last = steps.at(-1);
  const many = steps.length > LOOKS_SEEN;
  // A line the person opened is seen whole, and the box is as high as it needs.
  const free = steps.some((step) => step !== last && chosen.get(step.call) === true);
  useLayoutEffect(() => {
    const element = box.current;
    if (element !== null && many && !free && following.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [steps, latest, many, free]);
  // One that waits for its turn is not at work: only the one the person is asked about.
  const now =
    live &&
    steps.some(
      (step) =>
        step.call === asked ||
        (isGoing(step) && step.command?.waiting !== true && step.change?.waiting !== true),
    );
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={`box ${now ? 'now' : ''} ${many && !free ? 'many' : ''}`}
      onScroll={({ currentTarget: element }) => {
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 4;
      }}
    >
      {steps.map((step) => {
        const fact = facts[String(step.call)];
        return (
          <StepRow
            key={step.call}
            note={step}
            live={live}
            asked={step.call === asked}
            shell={shell}
            command={fact?.command}
            ended={fact?.ended}
            paths={paths}
            latest={latest && step === last}
            clock={!known(step.call)}
            chosen={chosen.get(step.call)}
            onToggle={onToggle}
            change={change(step)}
          />
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------ what goes on now

/** How long one thing goes on before its time is shown: what ends sooner needs none. */
export const CLOCK_AFTER_MS = 3000;

/**
 * How long the thing at work has gone on, counting up, once it takes a
 * while. Without a moment it began at, it counts from when it is first
 * drawn. It is not read out as it ticks.
 */
export function Clock({ startedAt }: { startedAt?: number | undefined }): ReactNode {
  const [drawnAt] = useState(() => performance.now());
  const [now, setNow] = useState(drawnAt);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(performance.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const elapsed = now - (startedAt ?? drawnAt);
  return elapsed < CLOCK_AFTER_MS ? null : (
    <span aria-hidden="true" className="work-clock">
      {formatElapsed(elapsed)}
    </span>
  );
}

/** The line that says what goes on now, when no step does: that the model thinks, and about what. */
export function NowLine({
  words,
  startedAt,
  clock = true,
}: {
  words: string;
  startedAt?: number | undefined;
  /** Left out when it is not known how long this goes on already. */
  clock?: boolean;
}): ReactNode {
  return (
    <p className="work-now">
      <span className="shimmer">{words}</span>
      {clock && <Clock startedAt={startedAt} />}
    </p>
  );
}
