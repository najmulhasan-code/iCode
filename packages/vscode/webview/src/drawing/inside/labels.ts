import { asText } from './colour';
import type { Read } from './readable';

/**
 * Keeps the lines of a drawing off its text. A library places both without
 * looking at the other, so a line can run through a label. Such a label gets
 * an edge in the colour that lies under it, in front of the line.
 */

/** How wide that edge is, in pixels: half of it lies outside the letters. */
const EDGE = 5;
/** How far apart the points of a line are looked at, in units of the drawing, and the most of them. */
const STEP = 3;
const MOST_POINTS = 600;
/** What is wider than this is an area that carries its text, and no line, in pixels. */
const WIDEST_LINE = 6;

const LINES = 'path, line, polyline, polygon, rect, circle, ellipse';
const NOT_SEEN = 'defs, marker, clipPath, mask, pattern';

/** What a text has from where it stands, and has to keep when it is moved. */
const KEPT = [
  'fill',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'text-anchor',
  'dominant-baseline',
] as const;

interface Line {
  readonly element: SVGGeometryElement;
  readonly box: DOMRect;
}

/** Whether a line runs through the letters in a box. Both are measured on the page. */
function crosses({ element, box: around }: Line, box: DOMRect): boolean {
  const onPage = element.getScreenCTM();
  const apart =
    around.right < box.left ||
    around.left > box.right ||
    around.bottom < box.top ||
    around.top > box.bottom;
  if (apart || onPage === null) {
    return false;
  }
  // Above and below the letters, a box has room that is empty most of the time.
  const empty = box.height / 5;
  const length = element.getTotalLength();
  // A shape without any size has no points to ask for.
  if (length === 0) {
    return false;
  }
  const step = Math.max(STEP, length / MOST_POINTS);
  for (let at = 0; at <= length; at += step) {
    const { x, y } = element.getPointAtLength(at).matrixTransform(onPage);
    if (x > box.left - 1 && x < box.right + 1 && y > box.top + empty && y < box.bottom - empty) {
      return true;
    }
  }
  return false;
}

/** Moves a text in front of everything else, with the look and the place it has. */
function toFront(text: SVGTextElement, drawing: SVGSVGElement): void {
  const place = drawing
    .getScreenCTM()
    ?.inverse()
    .multiply(text.getScreenCTM() ?? new DOMMatrix());
  if (place === undefined) {
    return;
  }
  for (const part of [text, ...text.querySelectorAll('tspan')]) {
    const styles = getComputedStyle(part);
    for (const name of KEPT) {
      part.style.setProperty(name, styles.getPropertyValue(name));
    }
  }
  const { a, b, c, d, e, f } = place;
  text.setAttribute('transform', `matrix(${[a, b, c, d, e, f].map(String).join(' ')})`);
  drawing.append(text);
}

export function freeLabels(drawing: SVGSVGElement, read: readonly Read[]): void {
  const lines = [...drawing.querySelectorAll<SVGGeometryElement>(LINES)]
    .filter((line) => {
      const { stroke, strokeWidth } = getComputedStyle(line);
      return (
        stroke !== 'none' &&
        Number.parseFloat(strokeWidth) <= WIDEST_LINE &&
        line.closest(NOT_SEEN) === null
      );
    })
    .map((element) => ({ element, box: element.getBoundingClientRect() }));
  const unders = new Map(
    read.flatMap(({ text, under }) => {
      const whole = text.closest('text');
      return whole === null ? [] : [[whole, under] as const];
    }),
  );
  for (const [text, under] of unders) {
    const box = text.getBoundingClientRect();
    const through = lines.filter((line) => crosses(line, box));
    if (through.length === 0 || getComputedStyle(text).stroke !== 'none') {
      continue;
    }
    text.style.setProperty('paint-order', 'stroke');
    text.style.setProperty('stroke', asText(under));
    text.style.setProperty('stroke-width', `${String(EDGE)}px`);
    text.style.setProperty('stroke-linejoin', 'round');
    const hidden = through.some(
      ({ element }) =>
        (text.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    );
    if (hidden) {
      toFront(text, drawing);
    }
  }
}
