/**
 * What the chat page and the frame that draws say to each other. The page
 * trusts nothing that comes out of the frame: an answer counts only when it
 * has exactly this shape, and its markup is shown only where no script runs.
 */

/** What a picture is written in: the language of Mermaid, or SVG or HTML with CSS. */
export type PictureKind = 'mermaid' | 'picture';

/** The colours and the font of the chat, with every colour as `rgb(...)`. */
export interface Look {
  readonly dark: boolean;
  /** Whether the theme is one of high contrast. */
  readonly high: boolean;
  readonly font: string;
  readonly ground: string;
  readonly ink: string;
  readonly quietInk: string;
  readonly box: string;
  readonly edge: string;
  readonly rule: string;
  readonly blue: string;
  readonly orange: string;
  readonly green: string;
  readonly purple: string;
  readonly yellow: string;
  readonly red: string;
  readonly grey: string;
}

/** One picture to draw. */
export interface Order {
  readonly id: number;
  readonly kind: PictureKind;
  readonly text: string;
  /** The width there is for it, in pixels. */
  readonly width: number;
  readonly look: Look;
}

/** A picture that is drawn: it needs no script and no style written into its markup. */
export interface Drawn {
  readonly markup: string;
  readonly css: string;
  /** Its size at the scale of 1, in pixels. */
  readonly width: number;
  readonly height: number;
  /** How far it can shrink with its smallest text still readable. Above 1, it has to grow. */
  readonly leastScale: number;
  readonly ground: string;
}

/** Why there is no picture, in words a model can work with. */
export interface NotDrawn {
  readonly why: string;
  /** The line of the text where it goes wrong, counted from 1, when that is known. */
  readonly line?: number;
}

/** What comes of an order. */
export type Result = { readonly drawn: Drawn } | { readonly notDrawn: NotDrawn };

/** The answer to an order. */
export interface Answer {
  readonly id: number;
  readonly result: Result;
}

/** The longest text that is drawn, in characters. */
export const LONGEST_TEXT = 50_000;
/** The largest picture that is shown, in pixels along one side. */
export const LARGEST_SIDE = 8_000;
/** The longest reason that is passed on, in characters. */
const LONGEST_REASON = 600;

const COLOUR = /^rgba?\([\d., ]{5,40}\)$/;

function isSize(value: unknown, most: number): value is number {
  return typeof value === 'number' && value > 0 && value <= most;
}

function readDrawn(value: unknown): Drawn | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { markup, css, width, height, leastScale, ground } = value as Record<string, unknown>;
  return typeof markup === 'string' &&
    typeof css === 'string' &&
    isSize(width, LARGEST_SIDE) &&
    isSize(height, LARGEST_SIDE) &&
    isSize(leastScale, 10) &&
    typeof ground === 'string' &&
    COLOUR.test(ground)
    ? { markup, css, width, height, leastScale, ground }
    : undefined;
}

function readNotDrawn(value: unknown): NotDrawn | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { why, line } = value as Record<string, unknown>;
  if (typeof why !== 'string') {
    return undefined;
  }
  const short = why.slice(0, LONGEST_REASON);
  return Number.isSafeInteger(line) && Number(line) > 0
    ? { why: short, line: Number(line) }
    : { why: short };
}

/** Reads what came out of the frame, or undefined when it is not an answer. */
export function readAnswer(value: unknown): Answer | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { id, result } = value as Record<string, unknown>;
  if (typeof id !== 'number' || typeof result !== 'object' || result === null) {
    return undefined;
  }
  const { drawn, notDrawn } = result as Record<string, unknown>;
  const picture = readDrawn(drawn);
  const reason = readNotDrawn(notDrawn);
  return picture !== undefined
    ? { id, result: { drawn: picture } }
    : reason === undefined
      ? undefined
      : { id, result: { notDrawn: reason } };
}
