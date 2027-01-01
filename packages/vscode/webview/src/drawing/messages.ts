import { type DrawingKind, MAX_DRAWING_PROBLEM } from '@icode/protocol';

/**
 * What the chat page and the frame that draws say to each other. The page
 * trusts nothing that comes out of the frame: an answer counts only when it
 * has exactly this shape, and its markup is shown only where no script runs.
 */

/** The colours, the font and the text size of the chat, with every colour as `rgb(...)`. */
export interface Look {
  readonly dark: boolean;
  /** Whether the theme is one of high contrast. */
  readonly high: boolean;
  readonly font: string;
  /** How much larger than usual the person has the text of the chat. A picture grows by as much. */
  readonly zoom: number;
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

/** The drawings that become a still picture. A scene runs in a frame of its own. */
export type PictureKind = Exclude<DrawingKind, 'scene'>;

export interface Order {
  readonly id: number;
  readonly kind: PictureKind;
  readonly text: string;
  /** The width there is for it, in pixels, before it is made larger with the text of the chat. */
  readonly width: number;
  readonly look: Look;
}

/** The size of words that read well in a side panel, in pixels. */
export const GOOD_TEXT = 12;
/** The size of the smallest words that can still be read, in pixels. */
export const LEAST_TEXT = 8;

/** A picture that is drawn: it needs no script and no style written into its markup. */
export interface Drawn {
  readonly markup: string;
  readonly css: string;
  /** Its size at the scale of 1, in pixels. */
  readonly width: number;
  readonly height: number;
  /** The scale at which its smallest words read well. Above 1, it has to grow for that. */
  readonly goodScale: number;
  readonly ground: string;
  /** What the picture calls itself, for those who do not see it. */
  readonly name?: string;
}

/** The files that a picture can be saved as. */
export type PictureFormat = 'png' | 'svg';

/** A picture that is drawn already, to be made into a file. */
export interface FileOrder {
  readonly id: number;
  readonly format: PictureFormat;
  readonly drawn: Drawn;
  readonly look: Look;
}

/** Why there is no picture, in words a model can work with. */
export interface NotDrawn {
  readonly why: string;
  /** The line of the text where it goes wrong, counted from 1, when that is known. */
  readonly line?: number;
  /** Set when nothing is wrong with the text: this window cannot draw. */
  readonly textIsFine?: true;
}

export type Result = { readonly drawn: Drawn } | { readonly notDrawn: NotDrawn };

export interface Answer {
  readonly id: number;
  readonly result: Result;
}

/** The longest text that is drawn, in characters. */
export const LONGEST_TEXT = 50_000;
/** The largest picture that is shown, in pixels along one side. */
export const LARGEST_SIDE = 8_000;

const COLOUR = /^rgba?\([\d., ]{5,40}\)$/;

function isSize(value: unknown, most: number): value is number {
  return typeof value === 'number' && value > 0 && value <= most;
}

/** The most characters of the name of a picture. */
const LONGEST_NAME = 200;

/** Words out of a picture, which can be any, as one line of plain text. */
function plainLine(words: unknown, most: number): string | undefined {
  return typeof words === 'string'
    ? words
        .replace(/[\s\p{Cc}]+/gu, ' ')
        .trim()
        .slice(0, most) || undefined
    : undefined;
}

function readDrawn(value: unknown): Drawn | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { markup, css, width, height, goodScale, ground, name } = value as Record<string, unknown>;
  const called = plainLine(name, LONGEST_NAME);
  return typeof markup === 'string' &&
    typeof css === 'string' &&
    isSize(width, LARGEST_SIDE) &&
    isSize(height, LARGEST_SIDE) &&
    isSize(goodScale, 10) &&
    typeof ground === 'string' &&
    COLOUR.test(ground)
    ? {
        markup,
        css,
        width,
        height,
        goodScale,
        ground,
        ...(called === undefined ? {} : { name: called }),
      }
    : undefined;
}

function readNotDrawn(value: unknown): NotDrawn | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { why, line } = value as Record<string, unknown>;
  const short = plainLine(why, MAX_DRAWING_PROBLEM);
  if (short === undefined) {
    return undefined;
  }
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

/** The largest file that is taken out of the frame, in bytes. */
export const LARGEST_FILE = 64 * 1024 * 1024;

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Whether these are the bytes of a PNG, by what every PNG begins with. */
export function isPng(bytes: Uint8Array): boolean {
  return PNG_START.every((byte, at) => bytes[at] === byte);
}

export type MadeFile = { readonly file: ArrayBuffer | string } | { readonly notMade: string };

/** Reads the answer to an order for a file, or gives undefined when it is not one. */
export function readFileAnswer(
  value: unknown,
  id: number,
  format: PictureFormat,
): MadeFile | undefined {
  if (typeof value !== 'object' || value === null || (value as { id?: unknown }).id !== id) {
    return undefined;
  }
  const { file, notDrawn } = value as Record<string, unknown>;
  if (format === 'png' && file instanceof ArrayBuffer && file.byteLength <= LARGEST_FILE) {
    return isPng(new Uint8Array(file)) ? { file } : undefined;
  }
  if (format === 'svg' && typeof file === 'string' && file.length <= LARGEST_FILE) {
    return file.startsWith('<svg ') ? { file } : undefined;
  }
  const reason = readNotDrawn(notDrawn);
  return reason === undefined ? undefined : { notMade: reason.why };
}
