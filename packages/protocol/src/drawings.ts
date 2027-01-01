import type { RequestId } from './messages.js';

// A reply can hold drawings: code blocks whose first word names something a
// client draws in place of showing it as code. Only the client can tell
// whether a drawing came out, so the core asks it before a reply ends, and has
// the model correct what could not be drawn.

/**
 * The words that begin a block a client may draw. `mermaid`: a text in the
 * language of Mermaid. `picture`: one SVG, or HTML with CSS. `scene`:
 * JavaScript that makes a 3D scene with Three.js.
 */
export const DRAWING_KINDS = ['mermaid', 'picture', 'scene'] as const;
export type DrawingKind = (typeof DRAWING_KINDS)[number];

export interface Drawing {
  readonly kind: DrawingKind;
  /** What stands between the fences of the block, without its last line end. */
  readonly text: string;
}

/**
 * Notification from the core: the model has ended a reply that holds these
 * drawings. The client answers with `chat/drawn` once each is drawn or cannot
 * be, and at once when no page is there to draw them. The turn waits for that
 * answer for a limited time. Sent only to a client that named the kinds it
 * draws at `initialize`.
 */
export const CHAT_DRAWINGS_METHOD = 'chat/drawings';

/** Request from a client: which drawings could not be drawn, and why. */
export const CHAT_DRAWN_METHOD = 'chat/drawn';

/**
 * Notification from the core: the model corrected a drawing of this turn. The
 * client shows `now` where it held a place for `was`. Until the turn ends, a
 * drawing that could not be drawn may still be corrected.
 */
export const CHAT_REDRAWN_METHOD = 'chat/redrawn';

export interface ChatDrawingsParams {
  readonly requestId: RequestId;
  /** Names the question in its answer. */
  readonly check: string;
  readonly drawings: readonly Drawing[];
}

/** The most characters of what is wrong with a drawing. */
export const MAX_DRAWING_PROBLEM = 600;

/** A drawing that could not be drawn. */
export interface DrawingProblem {
  /** Its place in the list that was asked about, from zero. */
  readonly drawing: number;
  /** What is wrong with it, for the model to correct. */
  readonly problem: string;
  /** The line of its text where that is, from one, when it is known. */
  readonly line?: number;
}

export interface ChatDrawnParams {
  readonly check: string;
  /** Empty when all were drawn, and when nobody could see whether they were. */
  readonly problems: readonly DrawingProblem[];
}

export interface ChatRedrawnParams {
  readonly requestId: RequestId;
  readonly was: Drawing;
  readonly now: Drawing;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isId(value: unknown): value is RequestId {
  return typeof value === 'string' || typeof value === 'number';
}

export function isDrawingKind(value: unknown): value is DrawingKind {
  return DRAWING_KINDS.includes(value as DrawingKind);
}

function isDrawing(value: unknown): value is Drawing {
  return isRecord(value) && isDrawingKind(value.kind) && typeof value.text === 'string';
}

export function isChatDrawingsParams(value: unknown): value is ChatDrawingsParams {
  return (
    isRecord(value) &&
    isId(value.requestId) &&
    typeof value.check === 'string' &&
    Array.isArray(value.drawings) &&
    value.drawings.length > 0 &&
    value.drawings.every(isDrawing)
  );
}

function isDrawingProblem(value: unknown): value is DrawingProblem {
  return (
    isRecord(value) &&
    isCount(value.drawing) &&
    typeof value.problem === 'string' &&
    value.problem.trim() !== '' &&
    value.problem.length <= MAX_DRAWING_PROBLEM &&
    (value.line === undefined || (isCount(value.line) && value.line > 0))
  );
}

export function isChatDrawnParams(value: unknown): value is ChatDrawnParams {
  return (
    isRecord(value) &&
    typeof value.check === 'string' &&
    Array.isArray(value.problems) &&
    value.problems.every(isDrawingProblem)
  );
}

export function isChatRedrawnParams(value: unknown): value is ChatRedrawnParams {
  return isRecord(value) && isId(value.requestId) && isDrawing(value.was) && isDrawing(value.now);
}
