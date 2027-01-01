import type { Drawn, Order } from '../messages';
import { readColour, asText } from './colour';
import { freeLabels } from './labels';
import { makeReadable, textsOf } from './readable';
import { takeStyles } from './styles';

/** The smallest text that reads well in a side panel, in pixels. */
export const LEAST_TEXT = 12;
/** Room around a picture for the lines at its edge, and more on a ground of its own. */
const EDGE = 4;
const OWN_EDGE = 12;

/** Why a picture without any shape or text counts as not drawn. */
export const EMPTY = 'the picture is empty';

/** The size of the smallest text as it is shown now, in pixels. */
function smallestText(root: Element): number {
  const sizes = textsOf(root).map((text) => {
    const size = Number.parseFloat(getComputedStyle(text).fontSize);
    const matrix = text instanceof SVGGraphicsElement ? text.getScreenCTM() : null;
    return size * (matrix === null ? 1 : Math.hypot(matrix.b, matrix.d));
  });
  return Math.min(LEAST_TEXT * 10, ...sizes.filter((size) => size > 0));
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function around(boxes: readonly Box[]): Box {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
}

function overlap(one: Box, other: Box): Box {
  const x = Math.max(one.x, other.x);
  const y = Math.max(one.y, other.y);
  return {
    x,
    y,
    width: Math.max(1, Math.min(one.x + one.width, other.x + other.width) - x),
    height: Math.max(1, Math.min(one.y + one.height, other.y + other.height) - y),
  };
}

/** The part of a drawing it says it shows. */
function shownPart(svg: SVGSVGElement): Box {
  const { width, height } = svg.viewBox.baseVal;
  if (width > 0 && height > 0) {
    return svg.viewBox.baseVal;
  }
  const own = svg.getBoundingClientRect();
  return { x: 0, y: 0, width: own.width, height: own.height };
}

/** Where a text lies, in the units of the drawing. */
function placeOf(text: SVGGraphicsElement, svg: SVGSVGElement): Box {
  const box = text.getBoundingClientRect();
  const back = svg.getScreenCTM()?.inverse();
  const from = new DOMPoint(box.left, box.top).matrixTransform(back);
  const to = new DOMPoint(box.right, box.bottom).matrixTransform(back);
  return { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y };
}

/**
 * Finishes one drawing that is on the page.
 *
 * It keeps the part it says it shows, made larger where a text would be cut off.
 *
 * @param laidOut Whether a library laid it out. Such a drawing can have room
 *   left at its edges, which is cut off, and lines that run through its text.
 * @returns The drawing, and how many of its texts are wider than what they stand on.
 */
export function finishSvg(
  svg: SVGSVGElement,
  order: Order,
  laidOut: boolean,
  ground: string,
): { readonly drawn: Drawn; readonly spills: number } {
  const part = shownPart(svg);
  svg.removeAttribute('width');
  svg.removeAttribute('height');
  svg.style.removeProperty('max-width');
  const show = ({ x, y, width, height }: Box): void => {
    svg.setAttribute('viewBox', [x, y, width, height].map(String).join(' '));
    svg.style.setProperty('display', 'block');
    svg.style.setProperty('width', `${String(width)}px`);
    svg.style.setProperty('height', `${String(height)}px`);
  };
  show(part);
  const painted = svg.getBBox();
  if (painted.width === 0 && painted.height === 0) {
    throw new Error(EMPTY);
  }
  const texts = textsOf(svg).filter((text) => text instanceof SVGGraphicsElement);
  const shape = laidOut ? overlap(painted, part) : part;
  const whole = around([shape, ...texts.map((text) => placeOf(text, svg))]);
  const grown = whole.width > part.width || whole.height > part.height;
  const edge = ground !== order.look.ground ? OWN_EDGE : laidOut || grown ? EDGE : 0;
  const size = {
    x: whole.x - edge,
    y: whole.y - edge,
    width: Math.ceil(whole.width + 2 * edge),
    height: Math.ceil(whole.height + 2 * edge),
  };
  show(size);
  const read = makeReadable(svg, readLook(order, ground));
  if (laidOut) {
    freeLabels(svg, read);
  }
  const leastScale = LEAST_TEXT / smallestText(svg);
  // The page gives the picture its size, so it fills what it gets.
  svg.style.setProperty('width', '100%');
  svg.style.setProperty('height', 'auto');
  const css = takeStyles();
  return {
    drawn: {
      markup: document.body.innerHTML,
      css,
      width: size.width,
      height: size.height,
      leastScale,
      ground: asText(readColour(ground)),
    },
    spills: read.filter(({ spills }) => spills).length,
  };
}

function readLook({ look }: Order, ground: string) {
  return { ground: readColour(ground), ink: readColour(look.ink), high: look.high };
}

/** Finishes a page of HTML, which lays itself out for the width there is. */
export function finishPage(order: Order): Drawn {
  const { body } = document;
  for (const text of textsOf(body)) {
    if (
      !(text instanceof SVGElement) &&
      Number.parseFloat(getComputedStyle(text).fontSize) < LEAST_TEXT
    ) {
      text.style.setProperty('font-size', `${String(LEAST_TEXT)}px`, 'important');
    }
  }
  for (const svg of body.querySelectorAll('svg')) {
    const short = LEAST_TEXT / smallestText(svg);
    if (short > 1) {
      svg.style.setProperty('min-width', `${String(svg.getBoundingClientRect().width * short)}px`);
    }
  }
  makeReadable(body, readLook(order, order.look.ground));
  const boxes = [body, ...body.querySelectorAll('*')].map((part) => part.getBoundingClientRect());
  const width = Math.ceil(Math.max(order.width, ...boxes.map((box) => box.right)));
  const height = Math.ceil(Math.max(...boxes.map((box) => box.bottom)));
  if (height <= 0) {
    throw new Error(EMPTY);
  }
  const css = takeStyles();
  return {
    markup: body.innerHTML,
    css,
    width,
    height,
    leastScale: 1,
    ground: asText(readColour(order.look.ground)),
  };
}
