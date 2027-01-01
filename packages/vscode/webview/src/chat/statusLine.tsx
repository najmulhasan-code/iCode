// The end of the line beside a reply: what the model does while it writes, and how it ended.
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Question } from './replyRowView';
import { type BackgroundFacts, backgroundFacts } from './replyRows';
import { type Status, endingOf, statusOf } from './status';
import type { Pending } from '../store';
import type { Shown } from './tasks';
import { CLOCK_AFTER_MS, formatElapsed } from './timing';

/** How long text may stand still before the status no longer says that it is written. */
export const TEXT_PAUSE_MS = 1500;

/** The dot at the end of the line and the few words beside it, while a reply is written. */
export function StatusLine({ pending }: { pending: Pending }): ReactNode {
  const { parts, thinking, startedAt, reply } = pending;
  const facts = useMemo(
    () => JSON.parse(backgroundFacts([parts])[0] ?? '{}') as BackgroundFacts,
    [parts],
  );
  const now = statusOf(parts, thinking, (call) => facts[String(call)]?.command);
  const typing = now.words === 'Typing';
  const [still, setStill] = useState('');
  useEffect(() => {
    if (!typing) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setStill(reply);
    }, TEXT_PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [typing, reply]);
  // Text that has stopped coming while the reply goes on: the model thinks.
  const paused = typing && still === reply && reply !== '';
  const about = paused ? `${now.about} paused` : now.about;
  // When the thing at work began. What was there when the chat was shown
  // began at a time nobody knows here, and has no clock.
  const [since, setSince] = useState<{ about: string; at: number | undefined }>(() => ({
    about,
    at: parts.length === 0 && thinking.length === 0 ? startedAt : undefined,
  }));
  if (since.about !== about) {
    setSince({ about, at: performance.now() });
  }
  return (
    <div className="status" aria-hidden="true">
      <Dot color={now.color} rests={now.rests} />
      {now.asks === true ? (
        <div className="status-asks">
          <Question text={now.words} />
          {now.then !== undefined && <div className="status-words status-talk">{now.then}</div>}
        </div>
      ) : (
        <div className={`status-words status-${now.color}`}>
          {paused ? 'Thinking' : now.words}
          {!now.rests && since.at !== undefined && <Clock key={about} startedAt={since.at} />}
        </div>
      )}
    </div>
  );
}

/** How long the thing at work has gone on, counting up, once it takes a while. */
function Clock({ startedAt }: { startedAt: number }): ReactNode {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(performance.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const elapsed = now - startedAt;
  return elapsed < CLOCK_AFTER_MS ? null : (
    <span className="clock">{`, ${formatElapsed(elapsed)}`}</span>
  );
}

/**
 * The end of the line of a task that is over, and how it went. It takes the
 * place of the status and stays with the task when the next one begins. A
 * screen reader hears it here, after the reply it is about.
 */
export function Resting({ shown }: { shown: readonly Shown[] }): ReactNode {
  const ending = endingOf(shown);
  if (ending === undefined) {
    return null;
  }
  const { words, took } = ending;
  return (
    <div
      className={`status ends-${words === 'Done' ? 'well' : words === 'Failed' ? 'bad' : 'early'}`}
    >
      <Dot color="answer" rests />
      <div className="status-words status-rests">
        {words}
        {took !== undefined && <span className="took">{` ${took}`}</span>}
      </div>
    </div>
  );
}

function Dot({ color, rests }: { color: Status['color']; rests: boolean }): ReactNode {
  return (
    <div className="dot-place" aria-hidden="true">
      <div className={`dot ${rests ? 'rests' : `works status-${color}`}`} />
    </div>
  );
}
