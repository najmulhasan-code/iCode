import type { Box } from './box';
import { cannot } from './cannot';
import { lengthOf, splitOutside } from './gradient';
import { named } from './plain';

/** The forms of a drawing, and what others are cut to. */

/** A length of a shape: from its style, which a stylesheet can set too, or from its attribute. */
function measure(shape: SVGElement, styles: CSSStyleDeclaration, name: string): number {
  const text = styles.getPropertyValue(name);
  if (/^-?[\d.e-]+px$/.test(text)) {
    return Number.parseFloat(text);
  }
  const own = (shape as unknown as Record<string, unknown>)[name];
  return own instanceof SVGAnimatedLength ? own.animVal.value : Number.NaN;
}

/** The outline of a shape, in its own units. */
export function outlineOf(shape: Element): Path2D | undefined {
  const styles = getComputedStyle(shape);
  const path = new Path2D();
  if (shape instanceof SVGPathElement) {
    const written = /^path\("(.*)"\)$/s.exec(styles.getPropertyValue('d'))?.[1];
    return new Path2D(written ?? shape.getAttribute('d') ?? '');
  }
  if (shape instanceof SVGRectElement) {
    const [x = 0, y = 0, width = 0, height = 0] = ['x', 'y', 'width', 'height'].map((name) =>
      measure(shape, styles, name),
    );
    const [rx, ry] = [measure(shape, styles, 'rx'), measure(shape, styles, 'ry')];
    const auto = (name: string): boolean => styles.getPropertyValue(name) === 'auto';
    const across = Math.min((auto('rx') ? ry : rx) || 0, width / 2);
    const down = Math.min((auto('ry') ? rx : ry) || 0, height / 2);
    if (width > 0 && height > 0) {
      path.roundRect(x, y, width, height, { x: across, y: down });
    }
    return path;
  }
  if (shape instanceof SVGCircleElement || shape instanceof SVGEllipseElement) {
    const round = shape instanceof SVGCircleElement;
    const [x, y] = [measure(shape, styles, 'cx') || 0, measure(shape, styles, 'cy') || 0];
    const across = measure(shape, styles, round ? 'r' : 'rx');
    const down = round ? across : measure(shape, styles, 'ry');
    if (across > 0 && down > 0) {
      path.ellipse(x, y, across, down, 0, 0, 2 * Math.PI);
    }
    return path;
  }
  if (shape instanceof SVGLineElement) {
    path.moveTo(shape.x1.animVal.value, shape.y1.animVal.value);
    path.lineTo(shape.x2.animVal.value, shape.y2.animVal.value);
    return path;
  }
  if (shape instanceof SVGPolylineElement || shape instanceof SVGPolygonElement) {
    for (const { x, y } of shape.animatedPoints) {
      path.lineTo(x, y);
    }
    if (shape instanceof SVGPolygonElement) {
      path.closePath();
    }
    return path;
  }
  return undefined;
}

/** The transform written on a part that is not laid out itself, such as one of a clip path. */
function writtenMatrix(part: SVGElement): DOMMatrix {
  const { transform } = getComputedStyle(part);
  if (transform !== 'none' && transform !== '') {
    return new DOMMatrix(transform);
  }
  const own =
    part instanceof SVGGraphicsElement ? part.transform.baseVal.consolidate()?.matrix : undefined;
  return own === undefined ? new DOMMatrix() : DOMMatrix.fromMatrix(own);
}

/** A form that CSS names, over the box of an element. */
function basicForm(text: string, box: Box): Path2D {
  const [, name = '', inside = ''] = /^([a-z]+)\((.*)\)/s.exec(text) ?? [];
  const path = new Path2D();
  const { x, y, width, height } = box;
  if (name === 'polygon') {
    for (const point of splitOutside(inside.replace(/^(nonzero|evenodd),/, ''), /,/)) {
      const [across = '0px', down = '0px'] = splitOutside(point, /\s/);
      path.lineTo(x + lengthOf(across, width), y + lengthOf(down, height));
    }
    path.closePath();
  } else if (name === 'circle' || name === 'ellipse') {
    const [sizes = '', place = '50% 50%'] = inside.split(/\s*at\s*/);
    const [across = '50%', down = '50%'] = splitOutside(place, /\s/);
    const [cx, cy] = [lengthOf(across, width), lengthOf(down, height)];
    const [first, second] = splitOutside(sizes, /\s/);
    const near = Math.min(cx, cy, width - cx, height - cy);
    if (first !== undefined && !/^(calc|[\d.])/.test(first)) {
      cannot(`the form ${first}`);
    }
    const side = name === 'circle' ? Math.hypot(width, height) / Math.SQRT2 : width;
    const rx =
      first === undefined
        ? name === 'circle'
          ? near
          : Math.min(cx, width - cx)
        : lengthOf(first, side);
    const ry =
      name === 'circle'
        ? rx
        : second === undefined
          ? Math.min(cy, height - cy)
          : lengthOf(second, height);
    path.ellipse(x + cx, y + cy, rx, ry, 0, 0, 2 * Math.PI);
  } else if (name === 'inset') {
    const [sides = '', round = '0px'] = inside.split(/\s*round\s*/);
    const [top = '0px', right = top, bottom = top, left = right] = splitOutside(sides, /\s/);
    const from = { x: lengthOf(left, width), y: lengthOf(top, height) };
    path.roundRect(
      x + from.x,
      y + from.y,
      width - from.x - lengthOf(right, width),
      height - from.y - lengthOf(bottom, height),
      splitOutside(round, /\s/).map((one) => lengthOf(one, width)),
    );
  } else {
    cannot(`the form ${name}`);
  }
  return path;
}

/** What an element is cut to by its style. `box` is that of the element, in the units it is painted in. */
export function clipOf(styles: CSSStyleDeclaration, box: Box): Path2D | undefined {
  const { clipPath } = styles;
  if (clipPath === 'none' || clipPath === '') {
    return undefined;
  }
  const clip = named(clipPath);
  if (clip === undefined) {
    return clipPath.startsWith('url(') ? undefined : basicForm(clipPath, box);
  }
  if (!(clip instanceof SVGClipPathElement)) {
    return undefined;
  }
  const shares = clip.clipPathUnits.baseVal === SVGUnitTypes.SVG_UNIT_TYPE_OBJECTBOUNDINGBOX;
  const outer = shares
    ? new DOMMatrix([box.width, 0, 0, box.height, box.x, box.y])
    : new DOMMatrix();
  const whole = new Path2D();
  for (const part of clip.children) {
    if (part instanceof SVGElement && !part.matches('title, desc')) {
      const outline = outlineOf(part) ?? cannot('a part cut out by text');
      whole.addPath(outline, outer.multiply(writtenMatrix(part)));
    }
  }
  return whole;
}
