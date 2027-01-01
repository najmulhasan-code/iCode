import type { Look } from '../messages';

/**
 * What the chat page and the frame of a 3D scene say to each other. The code
 * in the frame is written by a model, so the page takes nothing on trust that
 * comes out of it: a message counts only when it has one of these shapes.
 */

/** Where the camera is and what it looks at, so that a scene can start again as it was left. */
export type View = readonly number[];
/** Position, target and zoom. */
const VIEW_PARTS = 7;

/** What the page tells the frame. */
export type Told =
  | {
      readonly type: 'start';
      readonly code: string;
      readonly look: Look;
      /** Whether nothing moves unless the person asks for it. */
      readonly still: boolean;
      readonly name: string;
      readonly view: View | undefined;
    }
  | { readonly type: 'shown'; readonly shown: boolean }
  | { readonly type: 'ask' }
  | { readonly type: 'picture' }
  /** Asks for the scene as it is shown now, as a file. */
  | { readonly type: 'save' };

/** A mistake in the code of a scene. The line is left out when it is not known. */
export interface Mistake {
  readonly kind: string;
  readonly text: string;
  readonly line?: number;
}

/** The last picture of a scene: its pixels, as red, green, blue and alpha. */
export interface Still {
  readonly width: number;
  readonly height: number;
  /** Empty once the page has let go of them. What is painted stays. */
  pixels: ArrayBuffer;
  readonly view: View;
}

/** What the frame tells the page. */
export type Said =
  /** The library is there. */
  | { readonly type: 'ready' }
  /** The first picture is there. */
  | { readonly type: 'drawn' }
  /** The answer to `ask`: the frame is not stuck. */
  | { readonly type: 'alive' }
  /** The person wants to go on in the chat. */
  | { readonly type: 'leave' }
  | { readonly type: 'mistake'; readonly mistake: Mistake }
  | { readonly type: 'empty' }
  /** There is no 3D graphics here, or it went away. */
  | { readonly type: 'no-graphics' }
  | { readonly type: 'lost' }
  | { readonly type: 'picture'; readonly still: Still }
  /** The answer to `save`: a PNG. */
  | { readonly type: 'saved'; readonly png: ArrayBuffer }
  /** The person asks for a menu at this place of the frame. */
  | { readonly type: 'menu'; readonly x: number; readonly y: number }
  /** The pointer has come over the frame, or has left it. */
  | { readonly type: 'over'; readonly over: boolean };

const SIMPLE = ['ready', 'drawn', 'alive', 'leave', 'empty', 'no-graphics', 'lost'] as const;
const LONGEST_TEXT = 300;
/** The largest picture of a scene, in pixels along one side. */
export const LARGEST_SIDE = 4_096;
const LARGEST_FILE = 32_000_000;
/** What every PNG begins with, up to its width and its height. */
const PNG_START = [0x89504e47, 0x0d0a1a0a, 13, 0x49484452];

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null ? (value as Fields) : undefined;
}

function isWhole(value: unknown, most: number): value is number {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= most;
}

function readMistake(value: unknown): Mistake | undefined {
  const { kind, text, line } = fieldsOf(value) ?? {};
  if (typeof kind !== 'string' || !/^\w{1,40}$/.test(kind) || typeof text !== 'string') {
    return undefined;
  }
  const mistake = { kind, text: text.slice(0, LONGEST_TEXT) };
  return isWhole(line, 1_000_000) ? { ...mistake, line } : mistake;
}

function readStill(value: unknown): Still | undefined {
  const { width, height, pixels, view } = fieldsOf(value) ?? {};
  return isWhole(width, LARGEST_SIDE) &&
    isWhole(height, LARGEST_SIDE) &&
    pixels instanceof ArrayBuffer &&
    pixels.byteLength === width * height * 4 &&
    Array.isArray(view) &&
    view.length === VIEW_PARTS &&
    view.every((part) => Number.isFinite(part))
    ? { width, height, pixels, view: view as number[] }
    : undefined;
}

function isPng(value: unknown): value is ArrayBuffer {
  if (!(value instanceof ArrayBuffer) || value.byteLength < 24 || value.byteLength > LARGEST_FILE) {
    return false;
  }
  const words = new DataView(value);
  return (
    PNG_START.every((word, at) => words.getUint32(at * 4) === word) &&
    isWhole(words.getUint32(16), LARGEST_SIDE) &&
    isWhole(words.getUint32(20), LARGEST_SIDE)
  );
}

function isPlace(value: unknown): value is number {
  return Number.isFinite(value) && (value as number) >= 0 && (value as number) <= LARGEST_SIDE;
}

/** Reads what came out of the frame, or undefined when it is none of the messages. */
export function readSaid(value: unknown): Said | undefined {
  const { type, mistake, still, png, x, y, over } = fieldsOf(value) ?? {};
  if (type === 'mistake') {
    const read = readMistake(mistake);
    return read && { type, mistake: read };
  }
  if (type === 'picture') {
    const read = readStill(still);
    return read && { type, still: read };
  }
  if (type === 'saved') {
    return isPng(png) ? { type, png } : undefined;
  }
  if (type === 'menu') {
    return isPlace(x) && isPlace(y) ? { type, x, y } : undefined;
  }
  if (type === 'over') {
    return typeof over === 'boolean' ? { type, over } : undefined;
  }
  const simple = SIMPLE.find((one) => one === type);
  return simple && { type: simple };
}
