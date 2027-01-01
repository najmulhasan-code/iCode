import { readColour } from '../colour';
import { cannot } from './cannot';
import { lengthOf, paintGradient, splitOutside } from './gradient';

/** A box on the page, in its pixels. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What each side of a box takes: top, right, bottom, left. */
type Sides = readonly [number, number, number, number];
type Radius = readonly [number, number];
type Radii = readonly [Radius, Radius, Radius, Radius];

const SIDES = ['Top', 'Right', 'Bottom', 'Left'] as const;
const CORNERS = ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'] as const;
const NO_SIDES: Sides = [0, 0, 0, 0];

function pixels(text: string): number {
  return Number.parseFloat(text) || 0;
}

function four<Value>(make: (at: 0 | 1 | 2 | 3) => Value): [Value, Value, Value, Value] {
  return [make(0), make(1), make(2), make(3)];
}

function bordersOf(styles: CSSStyleDeclaration): Sides {
  return four((at) => pixels(styles[`border${SIDES[at]}Width`]));
}

function paddingsOf(styles: CSSStyleDeclaration): Sides {
  return four((at) => pixels(styles[`padding${SIDES[at]}`]));
}

function inset({ x, y, width, height }: Box, [top, right, bottom, left]: Sides): Box {
  return {
    x: x + left,
    y: y + top,
    width: Math.max(0, width - left - right),
    height: Math.max(0, height - top - bottom),
  };
}

function radiiOf(styles: CSSStyleDeclaration, { width, height }: Box): Radii {
  const radii = four((at): Radius => {
    const [across = '0px', down = across] = styles[`border${CORNERS[at]}Radius`].split(' ');
    return [lengthOf(across, width), lengthOf(down, height)];
  });
  // Where two corners need more than there is, all of them shrink alike.
  const [a, b, c, d] = radii;
  const share = Math.min(
    1,
    width / Math.max(a[0] + b[0], d[0] + c[0], 0.001),
    height / Math.max(a[1] + d[1], b[1] + c[1], 0.001),
  );
  return four((at) => [radii[at][0] * share, radii[at][1] * share]);
}

function shrink(radii: Radii, [top, right, bottom, left]: Sides): Radii {
  const beside = [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ] as const;
  return four((at) => [
    Math.max(0, radii[at][0] - beside[at][0]),
    Math.max(0, radii[at][1] - beside[at][1]),
  ]);
}

function add(path: Path2D, { x, y, width, height }: Box, radii: Radii): Path2D {
  path.roundRect(
    x,
    y,
    width,
    height,
    radii.map(([across, down]) => ({ x: across, y: down })),
  );
  return path;
}

/** The form of a box inside its border, to which what flows over is cut. */
export function insideOf(styles: CSSStyleDeclaration, box: Box): Path2D {
  const borders = bordersOf(styles);
  return add(new Path2D(), inset(box, borders), shrink(radiiOf(styles, box), borders));
}

interface Shadow {
  readonly colour: string;
  readonly x: number;
  readonly y: number;
  readonly blur: number;
  readonly spread: number;
  readonly inset: boolean;
}

/** Reads shadows as a browser writes them: the colour first. */
export function shadowsOf(text: string): Shadow[] {
  return text === 'none' || text === ''
    ? []
    : splitOutside(text, /,/).map((shadow) => {
        const parts = splitOutside(shadow, /\s/);
        const colour =
          parts.find((part) => /^[a-z]/i.test(part) && part !== 'inset') ?? 'rgb(0, 0, 0)';
        const [x = 0, y = 0, blur = 0, spread = 0] = parts
          .filter((part) => /^-?[\d.]/.test(part))
          .map(pixels);
        return { colour, x, y, blur, spread, inset: parts.includes('inset') };
      });
}

/** So far aside that only the shadow of what is painted there is seen. */
const ASIDE = 20_000;

/** Has only the shadow of what `paint` paints appear. Shadows know no scale, so they are given it. */
export function onlyShadow(
  brush: CanvasRenderingContext2D,
  { colour, x, y, blur }: Pick<Shadow, 'colour' | 'x' | 'y' | 'blur'>,
  paint: () => void,
): void {
  const { a, b, c, d } = brush.getTransform();
  brush.save();
  brush.shadowColor = colour;
  brush.shadowBlur = blur * Math.hypot(a, b);
  brush.shadowOffsetX = x * a + y * c + ASIDE;
  brush.shadowOffsetY = x * b + y * d;
  const before = brush.getTransform();
  brush.setTransform(new DOMMatrix([1, 0, 0, 1, -ASIDE, 0]).multiply(before));
  paint();
  brush.restore();
}

function paintShadows(
  brush: CanvasRenderingContext2D,
  styles: CSSStyleDeclaration,
  box: Box,
  within: boolean,
): void {
  const radii = radiiOf(styles, box);
  for (const shadow of shadowsOf(styles.boxShadow).reverse()) {
    if (shadow.inset !== within) {
      continue;
    }
    const { spread } = shadow;
    const all: Sides = [spread, spread, spread, spread];
    brush.save();
    const form = new Path2D();
    if (within) {
      brush.clip(insideOf(styles, box));
      const borders = bordersOf(styles);
      const inner = inset(inset(box, borders), all);
      form.rect(box.x - 500, box.y - 500, box.width + 1_000, box.height + 1_000);
      add(form, inner, shrink(shrink(radii, borders), all));
    } else {
      const outside = new Path2D();
      outside.rect(box.x - ASIDE, box.y - ASIDE, box.width + 2 * ASIDE, box.height + 2 * ASIDE);
      brush.clip(add(outside, box, radii), 'evenodd');
      const less: Sides = [-spread, -spread, -spread, -spread];
      // A sharp corner stays sharp, however far a shadow reaches.
      const wider = four((at): Radius =>
        radii[at][0] === 0
          ? [0, 0]
          : [Math.max(0, radii[at][0] + spread), Math.max(0, radii[at][1] + spread)],
      );
      add(form, inset(box, less), wider);
    }
    brush.fillStyle = '#000';
    onlyShadow(brush, shadow, () => {
      brush.fill(form, 'evenodd');
    });
    brush.restore();
  }
}

/** One of the values that a style has for each of its layers. */
function layerValue(text: string, layer: number): string {
  const values = splitOutside(text, /,/);
  return values[layer % values.length] ?? '';
}

function paintLayer(
  brush: CanvasRenderingContext2D,
  styles: CSSStyleDeclaration,
  image: string,
  layer: number,
  area: Box,
  scale: number,
): void {
  const [across = 'auto', down = 'auto'] = layerValue(styles.backgroundSize, layer).split(
    /\s(?![^(]*\))/,
  );
  const side = (text: string, whole: number): number =>
    text === 'auto' || text === 'cover' || text === 'contain' ? whole : lengthOf(text, whole);
  const [width, height] = [side(across, area.width), side(down, area.height)];
  if (width < 0.5 || height < 0.5) {
    return;
  }
  const place = (text: string, room: number): number => lengthOf(text, room);
  const x = place(layerValue(styles.backgroundPositionX, layer), area.width - width);
  const y = place(layerValue(styles.backgroundPositionY, layer), area.height - height);
  const repeat = layerValue(styles.backgroundRepeat, layer);
  brush.save();
  brush.translate(area.x + x, area.y + y);
  const whole = width >= area.width && height >= area.height && x === 0 && y === 0;
  if (whole || repeat === 'no-repeat') {
    paintGradient(brush, image, width, height);
  } else {
    const tile = document.createElement('canvas');
    tile.width = Math.max(1, Math.round(width * scale));
    tile.height = Math.max(1, Math.round(height * scale));
    const own = tile.getContext('2d');
    const pattern = brush.createPattern(tile, 'no-repeat');
    if (own === null || pattern === null) {
      return cannot('a pattern');
    }
    own.scale(tile.width / width, tile.height / height);
    paintGradient(own, image, width, height);
    const filled = brush.createPattern(tile, repeat);
    if (filled === null) {
      return cannot('a pattern');
    }
    filled.setTransform(new DOMMatrix([width / tile.width, 0, 0, height / tile.height, 0, 0]));
    brush.fillStyle = filled;
    const far = 4_000;
    const [wide, high] = [repeat !== 'repeat-y', repeat !== 'repeat-x'];
    brush.fillRect(
      wide ? -far : 0,
      high ? -far : 0,
      wide ? 3 * far : width,
      high ? 3 * far : height,
    );
  }
  brush.restore();
}

/** The part of a box that a word of CSS names. */
function partNamed(name: string, styles: CSSStyleDeclaration, box: Box): [Box, Sides] {
  const borders = bordersOf(styles);
  const paddings = paddingsOf(styles);
  const both = four((at) => borders[at] + paddings[at]);
  const sides = name === 'padding-box' ? borders : name === 'content-box' ? both : NO_SIDES;
  return [inset(box, sides), sides];
}

/** Paints what lies behind the content of a box. */
export function paintGround(
  brush: CanvasRenderingContext2D,
  styles: CSSStyleDeclaration,
  box: Box,
  scale: number,
): void {
  const images = styles.backgroundImage === 'none' ? [] : splitOutside(styles.backgroundImage, /,/);
  const radii = radiiOf(styles, box);
  const cutTo = (name: string): void => {
    const [part, sides] = partNamed(name, styles, box);
    brush.clip(add(new Path2D(), part, shrink(radii, sides)));
  };
  if (readColour(styles.backgroundColor).a > 0) {
    brush.save();
    cutTo(layerValue(styles.backgroundClip, Math.max(0, images.length - 1)));
    brush.fillStyle = styles.backgroundColor;
    brush.fillRect(box.x, box.y, box.width, box.height);
    brush.restore();
  }
  for (let layer = images.length - 1; layer >= 0; layer -= 1) {
    const image = images[layer] ?? '';
    // A file from elsewhere is not loaded on the page either.
    if (image.includes('gradient(')) {
      brush.save();
      cutTo(layerValue(styles.backgroundClip, layer));
      const [area] = partNamed(layerValue(styles.backgroundOrigin, layer), styles, box);
      paintLayer(brush, styles, image, layer, area, scale);
      brush.restore();
    }
  }
}

/** The dashes or dots of a line. As many as fit are spread over its whole length. */
function dashes(
  style: string,
  width: number,
  length: number,
): { dash: number[]; cap: CanvasLineCap } | undefined {
  if (style !== 'dashed' && style !== 'dotted') {
    return undefined;
  }
  const dotted = style === 'dotted';
  const thin = width < 3;
  const dash = dotted ? 0 : width * (thin ? 3 : 2);
  const both = dash + width * (dotted || thin ? 2 : 1);
  const count = Math.max(1, Math.round(length / both));
  return { dash: [dash, length / count - dash], cap: dotted ? 'round' : 'butt' };
}

/** How long the line around a box is, without what round corners save. */
function around({ width, height }: Box, radii: Radii): number {
  const saved = radii.reduce(
    (sum, [across, down]) => sum + ((across + down) / 2) * (2 - Math.PI / 2),
    0,
  );
  return 2 * (width + height) - saved;
}

function isSeen(style: string, width: number, colour: string): boolean {
  return width > 0 && style !== 'none' && style !== 'hidden' && readColour(colour).a > 0;
}

function paintBorders(
  brush: CanvasRenderingContext2D,
  styles: CSSStyleDeclaration,
  box: Box,
): void {
  const widths = bordersOf(styles);
  const sides = four((at) => ({
    width: widths[at],
    style: styles[`border${SIDES[at]}Style`],
    colour: styles[`border${SIDES[at]}Color`],
  }));
  const seen = sides.filter(({ style, width, colour }) => isSeen(style, width, colour));
  const [first] = seen;
  if (first === undefined) {
    return;
  }
  const radii = radiiOf(styles, box);
  const ring = add(new Path2D(), box, radii);
  add(ring, inset(box, widths), shrink(radii, widths));
  const alike =
    seen.length === 4 &&
    seen.every(
      (side) =>
        side.style === first.style && side.colour === first.colour && side.width === first.width,
    );
  const half: Sides = four(() => first.width / 2);
  const line = dashes(first.style, first.width, around(inset(box, half), shrink(radii, half)));
  if (seen.some(({ style, width }) => style === 'double' && width >= 3)) {
    cannot('a double border');
  }
  if (alike && line === undefined) {
    brush.fillStyle = first.colour;
    brush.fill(ring, 'evenodd');
    return;
  }
  if (alike && line !== undefined) {
    const middle = add(new Path2D(), inset(box, half), shrink(radii, half));
    brush.save();
    brush.strokeStyle = first.colour;
    brush.lineWidth = first.width;
    brush.lineCap = line.cap;
    brush.setLineDash(line.dash);
    brush.stroke(middle);
    brush.restore();
    return;
  }
  // Each side has its own part of the ring: up to where the inner corners meet the outer ones.
  const inner = inset(box, widths);
  const [left, top, right, bottom] = [box.x, box.y, box.x + box.width, box.y + box.height];
  const outer = [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ] as const;
  const corners = [
    [inner.x, inner.y],
    [inner.x + inner.width, inner.y],
    [inner.x + inner.width, inner.y + inner.height],
    [inner.x, inner.y + inner.height],
  ] as const;
  // With round corners the parts reach on to the middle, so that nothing of the ring is left out.
  const reach = Math.min(box.width, box.height) / 2;
  const towards = (at: 0 | 1 | 2 | 3): readonly [number, number] => {
    const [ox, oy] = outer[at];
    const [ix, iy] = corners[at];
    const [dx, dy] = [ix - ox, iy - oy];
    const most = Math.max(Math.abs(dx), Math.abs(dy));
    const round = radii[at][0] > 0 && dx !== 0 && dy !== 0;
    return round ? [ox + (dx / most) * reach, oy + (dy / most) * reach] : [ix, iy];
  };
  four((at) => {
    const { width, style, colour } = sides[at];
    if (!isSeen(style, width, colour)) {
      return;
    }
    const next = ((at + 1) % 4) as 0 | 1 | 2 | 3;
    const part = new Path2D();
    part.moveTo(...outer[at]);
    part.lineTo(...outer[next]);
    part.lineTo(...towards(next));
    part.lineTo(...towards(at));
    part.closePath();
    brush.save();
    brush.clip(part);
    const own = dashes(style, width, at % 2 === 0 ? box.width : box.height);
    if (own === undefined) {
      brush.fillStyle = colour;
      brush.fill(ring, 'evenodd');
    } else {
      const [from, to] = [outer[at], outer[next]];
      const [dx, dy] = [
        [0, 1],
        [-1, 0],
        [0, -1],
        [1, 0],
      ][at] ?? [0, 0];
      brush.strokeStyle = colour;
      brush.lineWidth = width;
      brush.lineCap = own.cap;
      brush.setLineDash(own.dash);
      brush.beginPath();
      brush.moveTo(from[0] + ((dx ?? 0) * width) / 2, from[1] + ((dy ?? 0) * width) / 2);
      brush.lineTo(to[0] + ((dx ?? 0) * width) / 2, to[1] + ((dy ?? 0) * width) / 2);
      brush.stroke();
    }
    brush.restore();
  });
}

/** Paints the borders of a cell that shares them with the cells beside it. */
function paintShared(brush: CanvasRenderingContext2D, styles: CSSStyleDeclaration, box: Box): void {
  const { x, y, width, height } = box;
  const lines = [
    [x, y, x + width, y],
    [x + width, y, x + width, y + height],
    [x, y + height, x + width, y + height],
    [x, y, x, y + height],
  ] as const;
  four((at) => {
    const wide = pixels(styles[`border${SIDES[at]}Width`]);
    const colour = styles[`border${SIDES[at]}Color`];
    if (isSeen(styles[`border${SIDES[at]}Style`], wide, colour)) {
      const [fromX, fromY, toX, toY] = lines[at];
      brush.fillStyle = colour;
      brush.fillRect(fromX - wide / 2, fromY - wide / 2, toX - fromX + wide, toY - fromY + wide);
    }
  });
}

/** Paints a box: its shadows, its ground and its border. */
export function paintBox(
  brush: CanvasRenderingContext2D,
  styles: CSSStyleDeclaration,
  box: Box,
  scale: number,
): void {
  if (styles.borderImageSource !== 'none') {
    cannot('a border made of an image');
  }
  const shared = styles.borderCollapse === 'collapse' && styles.display.startsWith('table');
  paintShadows(brush, styles, box, false);
  if (!styles.backgroundClip.includes('text')) {
    paintGround(brush, styles, box, scale);
  }
  paintShadows(brush, styles, box, true);
  if (shared) {
    paintShared(brush, styles, box);
  } else {
    paintBorders(brush, styles, box);
  }
  const outline = pixels(styles.outlineWidth);
  if (isSeen(styles.outlineStyle, outline, styles.outlineColor)) {
    const away = pixels(styles.outlineOffset) + outline / 2;
    const out: Sides = [-away, -away, -away, -away];
    brush.save();
    brush.strokeStyle = styles.outlineColor;
    brush.lineWidth = outline;
    brush.setLineDash(
      dashes(styles.outlineStyle, outline, around(box, radiiOf(styles, box)))?.dash ?? [],
    );
    brush.stroke(add(new Path2D(), inset(box, out), shrink(radiiOf(styles, box), out)));
    brush.restore();
  }
}
