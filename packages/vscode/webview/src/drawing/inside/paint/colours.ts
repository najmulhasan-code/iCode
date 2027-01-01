import { asText, readColour } from '../colour';
import type { Box } from './box';
import { cannot } from './cannot';
import { Painter } from './painter';
import { copyWithLook, fitted, makeGroup, named } from './plain';

/** What shapes are filled and drawn with: a colour, a gradient or a pattern. */

/** The elements that a gradient or a pattern takes its values from: itself, and those it names. */
function lineOf(element: Element): Element[] {
  const found: Element[] = [];
  for (
    let one: Element | undefined = element;
    one !== undefined && !found.includes(one);
    one = named(one.getAttribute('href') ?? one.getAttribute('xlink:href') ?? '')
  ) {
    found.push(one);
  }
  return found;
}

function valueOf(line: readonly Element[], name: string): string | undefined {
  return line.find((one) => one.hasAttribute(name))?.getAttribute(name) ?? undefined;
}

/** The share of the box, or the units, that a length is written in. */
function share(text: string, whole: number): number {
  const value = Number.parseFloat(text);
  return text.trim().endsWith('%') ? (value / 100) * whole : value;
}

function transformIn(
  line: readonly Element[],
  name: 'gradientTransform' | 'patternTransform',
): DOMMatrix {
  const owner = line.find((one) => one.hasAttribute(name));
  const list =
    owner instanceof SVGGradientElement
      ? owner.gradientTransform
      : owner instanceof SVGPatternElement
        ? owner.patternTransform
        : undefined;
  const matrix = list?.baseVal.consolidate()?.matrix;
  return matrix === undefined ? new DOMMatrix() : DOMMatrix.fromMatrix(matrix);
}

function addStops(gradient: CanvasGradient, line: readonly Element[]): void {
  const stops =
    line.find((one) => one.querySelector('stop') !== null)?.querySelectorAll('stop') ?? [];
  let last = 0;
  for (const stop of stops) {
    const styles = getComputedStyle(stop);
    const colour = readColour(styles.stopColor);
    last = Math.min(1, Math.max(last, stop.offset.baseVal));
    gradient.addColorStop(last, asText({ ...colour, a: colour.a * Number(styles.stopOpacity) }));
  }
}

function gradientFrom(
  brush: CanvasRenderingContext2D,
  element: SVGGradientElement,
  box: Box,
): CanvasGradient {
  const line = lineOf(element);
  if ((valueOf(line, 'spreadMethod') ?? 'pad') !== 'pad') {
    cannot('a gradient that repeats');
  }
  const shares = valueOf(line, 'gradientUnits') !== 'userSpaceOnUse';
  const view = element.ownerSVGElement?.viewBox.baseVal;
  const [width, height] = shares ? [1, 1] : [view?.width ?? 0, view?.height ?? 0];
  const matrix = (
    shares ? new DOMMatrix([box.width, 0, 0, box.height, box.x, box.y]) : new DOMMatrix()
  ).multiply(transformIn(line, 'gradientTransform'));
  const read = (name: string, otherwise: string, whole: number): number =>
    share(valueOf(line, name) ?? otherwise, whole);
  if (element instanceof SVGLinearGradientElement) {
    const [x1, y1] = [read('x1', '0%', width), read('y1', '0%', height)];
    const [x2, y2] = [read('x2', '100%', width), read('y2', '0%', height)];
    // However it is stretched, its colours lie in straight stripes. This is the line across them.
    const back = matrix.inverse();
    const length = (x2 - x1) ** 2 + (y2 - y1) ** 2;
    const across = ((x2 - x1) * back.a + (y2 - y1) * back.b) / length;
    const down = ((x2 - x1) * back.c + (y2 - y1) * back.d) / length;
    const steep = across ** 2 + down ** 2;
    const start = matrix.transformPoint({ x: x1, y: y1 });
    const flat = !Number.isFinite(steep) || steep === 0;
    const gradient = flat
      ? brush.createLinearGradient(start.x - 1e-3, 0, start.x, 0)
      : brush.createLinearGradient(
          start.x,
          start.y,
          start.x + across / steep,
          start.y + down / steep,
        );
    addStops(gradient, line);
    return gradient;
  }
  const size = Math.hypot(width, height) / Math.SQRT2;
  const [x, y, radius] = [
    read('cx', '50%', width),
    read('cy', '50%', height),
    read('r', '50%', size),
  ];
  const [fx, fy] = [
    read('fx', valueOf(line, 'cx') ?? '50%', width),
    read('fy', valueOf(line, 'cy') ?? '50%', height),
  ];
  const [from, to] = [matrix.transformPoint({ x: fx, y: fy }), matrix.transformPoint({ x, y })];
  const stretch = Math.hypot(matrix.a, matrix.b);
  const gradient = brush.createRadialGradient(
    from.x,
    from.y,
    read('fr', '0%', size) * stretch,
    to.x,
    to.y,
    radius * stretch,
  );
  addStops(gradient, line);
  return gradient;
}

/** Whether a round gradient is stretched to an oval, which no gradient of a canvas can be. */
export function isOval(paint: string, box: Box): boolean {
  const element = named(paint);
  if (!(element instanceof SVGRadialGradientElement)) {
    return false;
  }
  const line = lineOf(element);
  const shares = valueOf(line, 'gradientUnits') !== 'userSpaceOnUse';
  const { a, b, c, d } = (
    shares ? new DOMMatrix([box.width, 0, 0, box.height, 0, 0]) : new DOMMatrix()
  ).multiply(transformIn(line, 'gradientTransform'));
  return (
    Math.abs(Math.hypot(a, b) - Math.hypot(c, d)) > 0.01 * Math.hypot(a, b) ||
    Math.abs(a * c + b * d) > 0.01 * (a * a + b * b)
  );
}

/** Fills all there is with an oval gradient. */
export function fillOval(brush: CanvasRenderingContext2D, paint: string, box: Box): void {
  const element = named(paint);
  if (element instanceof SVGRadialGradientElement) {
    const line = lineOf(element);
    const shares = valueOf(line, 'gradientUnits') !== 'userSpaceOnUse';
    const matrix = (
      shares ? new DOMMatrix([box.width, 0, 0, box.height, box.x, box.y]) : new DOMMatrix()
    ).multiply(transformIn(line, 'gradientTransform'));
    const plain = element.cloneNode(true) as SVGRadialGradientElement;
    plain.setAttribute('gradientUnits', 'userSpaceOnUse');
    plain.setAttribute('gradientTransform', 'scale(1)');
    element.after(plain);
    // With shares of 1, a box of 1 stands for the units of the gradient.
    const [across = '50%', down = '50%', radius = '50%'] = ['cx', 'cy', 'r'].map((name) =>
      valueOf(line, name),
    );
    if (shares) {
      for (const [name, value] of Object.entries({ cx: across, cy: down, r: radius })) {
        plain.setAttribute(name, String(share(value, 1)));
      }
      for (const name of ['fx', 'fy'] as const) {
        const own = valueOf(line, name);
        if (own !== undefined) {
          plain.setAttribute(name, String(share(own, 1)));
        }
      }
    }
    brush.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
    brush.fillStyle = gradientFrom(brush, plain, box);
    plain.remove();
    const far = 1e5;
    brush.fillRect(-far, -far, 2 * far, 2 * far);
  }
}

/** The largest side of one piece of a pattern, in pixels. */
const LARGEST_TILE = 2_048;

function patternFrom(
  on: Painter,
  element: SVGPatternElement,
  box: Box,
  paint: (tile: Painter, group: SVGGElement) => void,
): CanvasPattern | undefined {
  const line = lineOf(element);
  const shares = valueOf(line, 'patternUnits') !== 'userSpaceOnUse';
  const [across, down] = shares ? [box.width, box.height] : [1, 1];
  const read = (name: string, whole: number): number =>
    share(valueOf(line, name) ?? '0', shares ? 1 : 0) * whole;
  const [x, y, width, height] = [
    read('x', across),
    read('y', down),
    read('width', across),
    read('height', down),
  ];
  const owner = line.find((one) => one.childElementCount > 0);
  if (!(width > 0 && height > 0) || owner === undefined) {
    return undefined;
  }
  const { a, b } = on.brush.getTransform();
  const matrix = transformIn(line, 'patternTransform');
  const fine = Math.min(
    Math.max(1, Math.hypot(a, b) * Math.hypot(matrix.a, matrix.b)),
    LARGEST_TILE / Math.max(width, height),
  );
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * fine));
  canvas.height = Math.max(1, Math.round(height * fine));
  const brush = canvas.getContext('2d');
  if (brush === null) {
    return cannot('a pattern');
  }
  const written = valueOf(line, 'viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const inside =
    written?.length === 4
      ? fitted(
          {
            x: written[0] ?? 0,
            y: written[1] ?? 0,
            width: written[2] ?? 1,
            height: written[3] ?? 1,
          },
          width,
          height,
          valueOf(line, 'preserveAspectRatio') ?? '',
        )
      : valueOf(line, 'patternContentUnits') === 'objectBoundingBox'
        ? new DOMMatrix([box.width, 0, 0, box.height, 0, 0])
        : new DOMMatrix([1, 0, 0, 1, -x, -y]);
  // It is laid out at the corner of the page for as long as it is painted.
  const place = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  place.style.cssText = `position:absolute;left:0;top:0;margin:0;width:${String(width)}px;height:${String(height)}px;overflow:visible`;
  const group = makeGroup(inside, ...[...owner.children].map((part) => copyWithLook(part)));
  place.append(group);
  document.body.append(place);
  const { left, top } = place.getBoundingClientRect();
  const [wide, high] = [canvas.width / width, canvas.height / height];
  paint(new Painter(brush, new DOMMatrix([wide, 0, 0, high, -left * wide, -top * high])), group);
  place.remove();
  const pattern = on.brush.createPattern(canvas, 'repeat');
  pattern?.setTransform(matrix.multiply(new DOMMatrix([1 / wide, 0, 0, 1 / high, x, y])));
  return pattern ?? undefined;
}

export type Fill = string | CanvasGradient | CanvasPattern;

/** What stands for a paint of a drawing on the canvas, or undefined for none. */
export function fillFor(
  on: Painter,
  paint: string,
  box: Box,
  paintGroup: (tile: Painter, group: SVGGElement) => void,
): Fill | undefined {
  if (paint === 'none' || paint === '') {
    return undefined;
  }
  if (!paint.startsWith('url(')) {
    return readColour(paint).a === 0 ? undefined : paint;
  }
  const element = named(paint);
  if (element instanceof SVGGradientElement) {
    return gradientFrom(on.brush, element, box);
  }
  if (element instanceof SVGPatternElement) {
    return patternFrom(on, element, box, paintGroup);
  }
  const otherwise = paint.replace(/^url\([^)]*\)\s*/, '');
  return otherwise === '' || otherwise === 'none' ? undefined : otherwise;
}
