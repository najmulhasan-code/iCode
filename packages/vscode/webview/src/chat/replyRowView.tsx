// One row of a reply with its part of the line at its left, and the words in it.
import { type ReactNode, memo } from 'react';
import { type BoxActions, Files, Pieces, Reads, StepBox } from '../tools/boxes';
import { CopyButton } from '../controls/copy';
import { linePieces } from '../tools/diffLines';
import { Bubble } from './bubble';
import { Markdown } from './markdown';
import type { BackgroundFacts, LineColor, ReplyRow } from './replyRows';
import type { ChatStore } from '../store';
import type { Shown } from './tasks';

/** A row with its part of the line at its left. There is no gap between two rows. */
export function LineRow({ line, children }: { line: LineColor; children: ReactNode }): ReactNode {
  return (
    <div className="line-row">
      <div className="line" aria-hidden="true">
        <span className={`line-${line}`} />
      </div>
      <div className="line-body">{children}</div>
    </div>
  );
}

export const ReplyRowView = memo(function ReplyRowView({
  row,
  line,
  live,
  facts,
  files,
  streaming,
  store,
  actions,
}: {
  row: ReplyRow;
  line: LineColor;
  live: boolean;
  facts: BackgroundFacts;
  files: string;
  streaming: boolean;
  store: ChatStore;
  actions: BoxActions;
}): ReactNode {
  return (
    <LineRow line={line}>
      {row.kind === 'text' && (
        <Words row={row} streaming={streaming} live={live} files={files} store={store} />
      )}
      {row.kind === 'asked' && <Question text={row.text} />}
      {row.kind === 'answered' && (
        <>
          <Bubble text={row.text} />
          {row.note !== undefined && <p className="bubble-note">{row.note}</p>}
        </>
      )}
      {row.kind === 'reads' && <Reads steps={row.steps} live={live} actions={actions} />}
      {row.kind === 'files' && <Files steps={row.steps} actions={actions} />}
      {row.kind === 'step' && (
        <StepBox
          note={row.step}
          live={live}
          fact={facts[String(row.step.call)]}
          actions={actions}
        />
      )}
    </LineRow>
  );
}, sameRow);

/** Rows are made anew each time the reply grows. One that says the same is not drawn again. */
function sameRow(
  one: { row: ReplyRow; facts: BackgroundFacts } & Record<string, unknown>,
  other: typeof one,
): boolean {
  const { row: a, facts: before, ...rest } = one;
  const { row: b, facts: after, ...others } = other;
  if (Object.keys(rest).some((name) => rest[name] !== others[name])) {
    return false;
  }
  if (a.kind === 'text' || a.kind === 'asked') {
    return a.kind === b.kind && a.text === b.text;
  }
  if (a.kind === 'answered') {
    return a.kind === b.kind && a.text === b.text && a.note === b.note;
  }
  const steps = (row: ReplyRow) =>
    row.kind === 'step'
      ? [row.step]
      : row.kind === 'reads' || row.kind === 'files'
        ? row.steps
        : [];
  const [own, now] = [steps(a), steps(b)];
  return (
    a.kind === b.kind &&
    own.length === now.length &&
    own.every(
      (step, at) =>
        step === now[at] &&
        JSON.stringify(before[String(step.call)]) === JSON.stringify(after[String(step.call)]),
    )
  );
}

/**
 * What the person is asked, under the box of what it is about. It is the only
 * bold thing the page itself makes, and is drawn as plain text: the words can
 * be those of the model, and what would be done is in the box.
 */
export function Question({ text }: { text: string }): ReactNode {
  return (
    <p className="question" dir="auto">
      <strong>
        <Pieces pieces={linePieces(text)} />
      </strong>
    </p>
  );
}

/** Words of the model. */
export function Words({
  row,
  streaming,
  live,
  files,
  store,
}: {
  row: Extract<ReplyRow, { kind: 'text' }>;
  streaming: boolean;
  live: boolean;
  files: string;
  store: ChatStore;
}): ReactNode {
  return (
    <div className="words">
      <ReplyText text={row.text} streaming={streaming} live={live} files={files} store={store} />
    </div>
  );
}

/** The text of a reply, drawn again only when it has changed, since turning Markdown into a page is slow. */
const ReplyText = memo(function ReplyText({
  text,
  streaming,
  live,
  files,
  store,
}: {
  text: string;
  streaming: boolean;
  live: boolean;
  /** The files the task worked on, a line for each. */
  files: string;
  store: ChatStore;
}): ReactNode {
  return (
    <Markdown
      text={text}
      streaming={streaming}
      live={live}
      files={files}
      onCopy={(copied) => store.copy(copied)}
      onOpenLink={(url) => {
        store.openLink(url);
      }}
      onOpenFile={(path, line) => {
        store.openFile(path, line);
      }}
    />
  );
});

/** The word that copies a reply. It shows while the pointer is over the reply, and when it is reached by a key. */
export function CopyReply({
  entry,
  store,
}: {
  entry: Shown | undefined;
  store: ChatStore;
}): ReactNode {
  return entry?.kind !== 'reply' ? null : (
    <div className="copy-reply">
      <CopyButton label="Copy reply" onCopy={() => store.copy(entry.text)} />
    </div>
  );
}
