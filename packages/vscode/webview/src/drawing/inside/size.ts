import { type Drawn, GOOD_TEXT, LARGEST_SIDE, LEAST_TEXT, type Order } from '../messages';
import { readColour, asText } from './colour';
import { freeLabels } from './labels';
import { makeReadable, textsOf } from './readable';
import { takeStyles } from './styles';

/** Room around a picture for the lines at its edge, and more on a ground of its own. */
const EDGE = 4;
const OWN_EDGE = 12;

/** The size of the usual text of the chat, in pixels. */
const USUAL_TEXT = 14;
/** The most that a picture grows for its smallest text. */
const MOST_GROWTH = 10;

/** Why a picture without any shape or text counts as not drawn. */
export const EMPTY = 'the picture is empty';

/** The size of the smallest text as it is shown now, in pixels. Endless without any text. */
function smallestText(root: Element): number {
  const sizes = textsOf(root).map((text) => {
    const size = Number.parseFloat(getComputedStyle(text).fontSize);
    const matrix = text instanceof SVGGraphicsElement ? text.getScreenCTM() : null;
    return size * (matrix === null ? 1 : Math.hypot(matrix.b, matrix.d));
  });
  return Math.min(...sizes.filter((size) => size > 0));
}

/** The scale at which the smallest text, as it is shown now, reads well. */
function goodScaleOf(root: Element): number {
  const growth = GOOD_TEXT / smallestText(root);
  return Math.min(Math.max(growth, 1 / MOST_GROWTH), MOST_GROWTH);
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

/** How many pixels a unit of the drawing takes, across and down. */
interface Scale {
  readonly across: number;
  readonly down: number;
}

const ONE_TO_ONE: Scale = { across: 1, down: 1 };

/** The size that something has on a page much wider than any picture. */
function sizeWithoutLimit(element: Element): DOMRect {
  const { style } = document.body;
  style.setProperty('width', `${String(LARGEST_SIDE * 100)}px`);
  const size = element.getBoundingClientRect();
  style.removeProperty('width');
  return size;
}

/**
 * The part of a drawing that it says it shows, and how large it says so.
 *
 * A drawing can have a size of its own, as an attribute or a style. One that
 * only fills the width it is given has none: its units count as pixels, and a
 * small one is made larger, as far as its text and the room allow.
 */
function saidSize(svg: SVGSVGElement, room: number): { part: Box; scale: Scale } {
  const here = svg.getBoundingClientRect();
  // What fills the width, or a part of it, is larger there than any picture.
  const far = sizeWithoutLimit(svg);
  const hasWidth = far.width <= LARGEST_SIDE;
  const box = svg.viewBox.baseVal;
  if (box.width === 0 || box.height === 0) {
    const own = { x: 0, y: 0, width: here.width, height: here.height };
    // What a drawing without any size gets from the browser says nothing about it.
    const says = hasWidth && (svg.hasAttribute('width') || svg.style.width !== '');
    const painted = svg.getBBox();
    const part = says ? own : hasWidth ? painted : around([own, painted]);
    return { part, scale: ONE_TO_ONE };
  }
  const part = { x: box.x, y: box.y, width: box.width, height: box.height };
  const own = hasWidth ? far : here;
  const across = own.width / part.width;
  const down = own.height / part.height;
  if (
    svg.preserveAspectRatio.baseVal.align === SVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_NONE
  ) {
    return { part, scale: { across, down } };
  }
  const said = Math.min(across, down);
  if (hasWidth) {
    return { part, scale: { across: said, down: said } };
  }
  const text = smallestText(svg);
  const byText = Number.isFinite(text) ? (said * USUAL_TEXT) / text : said;
  const larger = Math.max(1, Math.min(said, byText, room / part.height));
  const scale = Math.min(larger, far.height / part.height);
  return { part, scale: { across: scale, down: scale } };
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
 * It keeps the part it says it shows and the size it says, and that part is
 * made larger where a text would be cut off.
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
  const said = saidSize(svg, order.width);
  const { part } = said;
  let { across, down } = laidOut ? ONE_TO_ONE : said.scale;
  svg.removeAttribute('width');
  svg.removeAttribute('height');
  for (const limit of ['margin', 'min-width', 'min-height', 'max-width', 'max-height']) {
    svg.style.setProperty(limit, limit.startsWith('max') ? 'none' : '0');
  }
  svg.style.setProperty('box-sizing', 'content-box');
  const show = ({ x, y, width, height }: Box): void => {
    svg.setAttribute('viewBox', [x, y, width, height].map(String).join(' '));
    svg.style.setProperty('display', 'block');
    svg.style.setProperty('width', `${String(width * across)}px`);
    svg.style.setProperty('height', `${String(height * down)}px`);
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
    x: whole.x - edge / across,
    y: whole.y - edge / down,
    width: whole.width + (2 * edge) / across,
    height: whole.height + (2 * edge) / down,
  };
  const fits = Math.min(1, LARGEST_SIDE / Math.max(size.width * across, size.height * down));
  across *= fits;
  down *= fits;
  show(size);
  const read = makeReadable(svg, readLook(order, ground));
  if (laidOut) {
    freeLabels(svg, read);
  }
  const goodScale = goodScaleOf(svg);
  const shown = svg.getBoundingClientRect();
  const width = Math.min(Math.ceil(shown.width), LARGEST_SIDE);
  const height = Math.min(Math.ceil(shown.height), LARGEST_SIDE);
  // The page gives the picture its size, so it fills what it gets.
  svg.style.setProperty('box-sizing', 'border-box');
  svg.style.setProperty('width', '100%');
  svg.style.setProperty('height', 'auto');
  svg.style.setProperty('aspect-ratio', `${String(width)} / ${String(height)}`);
  const css = takeStyles();
  return {
    drawn: {
      markup: document.body.innerHTML,
      css,
      width,
      height,
      goodScale,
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
      Number.parseFloat(getComputedStyle(text).fontSize) < GOOD_TEXT
    ) {
      text.style.setProperty('font-size', `${String(GOOD_TEXT)}px`, 'important');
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
  const goodScale = goodScaleOf(body);
  const css = takeStyles();
  return {
    markup: body.innerHTML,
    css,
    width,
    height,
    goodScale,
    ground: asText(readColour(order.look.ground)),
  };
}
