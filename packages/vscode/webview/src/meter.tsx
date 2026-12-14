import { type ReactNode, useEffect, useReducer } from 'react';
import type { ContextState } from '../../src/panelProtocol';

/** What the meter draws and says for one state of a chat's context. */
export interface MeterView {
  /** A disc that fills, a bare count when the limit is unknown, or a mark for no estimate. */
  readonly shape: 'disc' | 'count' | 'unavailable';
  /** How full, in whole percent from 0 to 100. Only with a known limit. */
  readonly percent?: number;
  readonly level: 'calm' | 'high' | 'full';
  /** Written beside the shape, when there is something worth reading at a glance. */
  readonly short?: string;
  /** Everything in one sentence, for a screen reader. */
  readonly label: string;
  /** The details, as a first line and the lines under it. */
  readonly title: string;
  readonly detail: readonly string[];
}

/** From this share on the number is written out and the disc changes colour. */
const HIGH_PERCENT = 80;
const FULL_PERCENT = 95;

/** What the person can do. Nothing here promises that iCode shortens the conversation itself. */
const ADVICE = 'Shorten the next message or start a new chat if it fills.';

function whole(value: number): string {
  return value.toLocaleString('en-US');
}

/** A count in few characters: 950, 41k, 1.2M. */
function brief(value: number): string {
  if (value < 1000) {
    return String(value);
  }
  if (value < 999_500) {
    return `${String(Math.round(value / 1000))}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
}

/**
 * Turns the state the extension sent into what the meter shows. Every text
 * says that the size is an estimate, and nothing promises that the
 * conversation will be shortened for the person.
 */
export function describeContext(context: ContextState): MeterView {
  if (context.kind === 'unavailable') {
    return {
      shape: 'unavailable',
      level: 'calm',
      label: 'Context estimate unavailable. It appears again when the engine can give one.',
      title: 'Context estimate unavailable',
      detail: ['There is no reliable estimate now. It appears again when the engine can give one.'],
    };
  }
  const { usedTokens, limitTokens } = context;
  if (limitTokens === undefined) {
    return {
      shape: 'count',
      level: 'calm',
      short: brief(usedTokens),
      label: `Context about ${whole(usedTokens)} tokens, an estimate, limit unknown`,
      title: `Context: about ${whole(usedTokens)} tokens`,
      detail: ["An estimate. This model's limit is not known, so there is no percentage."],
    };
  }
  const percent = Math.min(100, Math.floor((usedTokens / limitTokens) * 100));
  const level = percent >= FULL_PERCENT ? 'full' : percent >= HIGH_PERCENT ? 'high' : 'calm';
  const counts = `${whole(usedTokens)} of ${whole(limitTokens)} tokens`;
  const sentence = `Context about ${String(percent)} percent full, ${counts}, an estimate`;
  return {
    shape: 'disc',
    percent,
    level,
    ...(level === 'calm' ? {} : { short: `${String(percent)}%` }),
    // What to do when it fills is said to a screen reader too, not only shown.
    label: level === 'calm' ? sentence : `${sentence}. ${ADVICE}`,
    title: `Context about ${String(percent)}% full`,
    detail: [
      counts,
      level === 'calm' ? "An estimate from the provider's last count." : `An estimate. ${ADVICE}`,
    ],
  };
}

/** Half the circumference trick: a stroke as wide as the disc draws a wedge. */
const WEDGE_LENGTH = 2 * Math.PI * 4;

function Shape({ view }: { view: MeterView }): ReactNode {
  if (view.shape === 'count') {
    return null;
  }
  return (
    <svg className={`context-disc ${view.level}`} viewBox="0 0 16 16" aria-hidden="true">
      {view.shape === 'disc' && (
        <circle
          className="wedge"
          cx="8"
          cy="8"
          r="4"
          strokeDasharray={`${String((WEDGE_LENGTH * (view.percent ?? 0)) / 100)} ${String(WEDGE_LENGTH)}`}
        />
      )}
      <circle className={view.shape === 'disc' ? 'rim' : 'rim dashed'} cx="8" cy="8" r="7" />
    </svg>
  );
}

/** Whether the pointer is on the meter or its details, whether it has the focus, and whether Escape closed it. */
export interface DetailsState {
  readonly hovered: boolean;
  readonly focused: boolean;
  readonly dismissed: boolean;
}

export type DetailsEvent = 'enter' | 'leave' | 'focus' | 'blur' | 'escape';

export const DETAILS_CLOSED: DetailsState = { hovered: false, focused: false, dismissed: false };

/**
 * When the details are open: while the pointer is on the meter or it has the
 * focus, until Escape. Escape closes them wherever the focus is, and they
 * stay closed until the pointer or the focus comes to the meter anew.
 */
export function detailsReducer(state: DetailsState, event: DetailsEvent): DetailsState {
  switch (event) {
    case 'enter':
      return { ...state, hovered: true, dismissed: false };
    case 'leave':
      return { ...state, hovered: false };
    case 'focus':
      return { ...state, focused: true, dismissed: false };
    case 'blur':
      return { ...state, focused: false };
    case 'escape':
      return { ...state, dismissed: true };
  }
}

export function detailsOpen(state: DetailsState): boolean {
  return (state.hovered || state.focused) && !state.dismissed;
}

/**
 * How full the chat's context is, inside the composer. Nothing is drawn until
 * a reply has ended. The details open on hover and on keyboard focus, stay
 * open while the pointer is on them or on the way to them, and close with
 * Escape wherever the focus is. Nothing moves.
 */
export function ContextMeter({ context }: { context: ContextState | null }): ReactNode {
  // The part that remembers the pointer and the focus exists only while there
  // is something to show, so nothing of it outlives the meter.
  return context === null ? null : <Meter view={describeContext(context)} />;
}

function Meter({ view }: { view: MeterView }): ReactNode {
  const [details, tell] = useReducer(detailsReducer, DETAILS_CLOSED);
  const open = detailsOpen(details);
  // The details can be open while the cursor is in the text box, so Escape is
  // heard on the whole page, and only while they are open.
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing) {
        // Marked as taken, so that this press closes the details and does
        // nothing else on the page, such as stopping a reply.
        event.preventDefault();
        tell('escape');
      }
    };
    // Heard before the page's own handlers.
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  // With a known limit this is a meter. Otherwise it is a labelled picture.
  const semantics =
    view.percent === undefined
      ? ({ role: 'img', 'aria-label': view.label } as const)
      : ({
          role: 'meter',
          'aria-label': 'Context',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': view.percent,
          'aria-valuetext': view.label,
        } as const);
  return (
    <span
      {...semantics}
      tabIndex={0}
      className="context-meter relative flex h-[22px] shrink-0 items-center gap-[5px] rounded px-[3px]"
      onMouseEnter={() => {
        tell('enter');
      }}
      onMouseLeave={() => {
        tell('leave');
      }}
      onFocus={() => {
        tell('focus');
      }}
      onBlur={() => {
        tell('blur');
      }}
    >
      {view.short !== undefined && (
        <span aria-hidden="true" className="meter-short text-[11.5px] tabular-nums">
          {view.short}
        </span>
      )}
      <Shape view={view} />
      {open && (
        // The label above already says all of this to a screen reader.
        <span aria-hidden="true" className="context-details">
          <strong className="block font-semibold">{view.title}</strong>
          {view.detail.map((line) => (
            <span key={line} className="block">
              {line}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
