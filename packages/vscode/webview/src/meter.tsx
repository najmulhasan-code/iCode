import { type KeyboardEvent, type ReactNode, useState } from 'react';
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
      label: 'Context estimate unavailable',
      title: 'Context estimate unavailable',
      detail: ['The last reply was not counted. The next counted reply brings it back.'],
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
  return {
    shape: 'disc',
    percent,
    level,
    ...(level === 'calm' ? {} : { short: `${String(percent)}%` }),
    label: `Context about ${String(percent)} percent full, ${counts}, an estimate`,
    title: `Context about ${String(percent)}% full`,
    detail: [
      counts,
      level === 'calm'
        ? "An estimate from the provider's last count."
        : 'An estimate. Shorten the next message or start a new chat if it fills.',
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

/**
 * How full the chat's context is, inside the composer. Nothing is drawn until
 * a reply has ended. The details open on hover and on keyboard focus, stay
 * open while the pointer is on them, and close with Escape. Nothing moves.
 */
export function ContextMeter({ context }: { context: ContextState | null }): ReactNode {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  if (context === null) {
    return null;
  }
  const view = describeContext(context);
  const open = (hovered || focused) && !dismissed;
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
      className="context-meter relative flex h-[22px] items-center gap-[5px] rounded px-[3px]"
      onMouseEnter={() => {
        setHovered(true);
        setDismissed(false);
      }}
      onMouseLeave={() => {
        setHovered(false);
      }}
      onFocus={() => {
        setFocused(true);
        setDismissed(false);
      }}
      onBlur={() => {
        setFocused(false);
      }}
      onKeyDown={(event: KeyboardEvent<HTMLSpanElement>) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setDismissed(true);
        }
      }}
    >
      {view.short !== undefined && (
        <span aria-hidden="true" className="text-[11.5px] tabular-nums">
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
