import type { Box } from './box';
import { cannot } from './cannot';
import { type Fill, fillFor, fillOval, isOval } from './colours';
import { layered } from './effects';
import { clipOf, outlineOf } from './form';
import type { Painter } from './painter';
import { copyWithLook, cutTo, keepStyles, makeGroup, named, ownMatrix } from './plain';
import { useFont } from './text';

/** Paints the parts of an SVG drawing, in their order. */

type PaintPage = (on: Painter, element: HTMLElement) => void;

const NOT_SEEN =
  'defs, marker, clipPath, mask, pattern, symbol, linearGradient, radialGradient, filter, style, title, desc, metadata, animate, animateTransform, animateMotion, set, stop';

function boxOf(part: SVGGraphicsElement): Box {
  const { x, y, width, height } = part.getBBox();
  return { x, y, width, height };
}

/** The numbers of a list of lengths, such as the dashes of a line. */
function lengths(text: string): number[] {
  return text === 'none' ? [] : text.split(/[\s,]+/).map((part) => Number.parseFloat(part) || 0);
}

/** Paints with a colour, a gradient or a pattern. A gradient stretched to an oval fills what was painted before. */
function paintWith(
  on: Painter,
  part: SVGGraphicsElement,
  paint: string,
  box: Box,
  page: PaintPage,
  put: (brush: CanvasRenderingContext2D, fill: Fill) => void,
): void {
  if (isOval(paint, box)) {
    on.layer(
      part,
      {
        then: (own) => {
          const brush = own.within(part);
          brush.globalCompositeOperation = 'source-in';
          fillOval(brush, paint, box);
        },
      },
      (own) => {
        put(own.within(part), '#000');
      },
    );
    return;
  }
  const fill = fillFor(on, paint, box, (tile, group) => {
    paintDrawing(tile, group, page);
  });
  if (fill !== undefined) {
    put(on.within(part), fill);
  }
}

function setLine(
  brush: CanvasRenderingContext2D,
  styles: CSSStyleDeclaration,
  part: Element,
): void {
  brush.lineWidth = Number.parseFloat(styles.strokeWidth);
  brush.lineCap = styles.strokeLinecap as CanvasLineCap;
  brush.lineJoin = styles.strokeLinejoin as CanvasLineJoin;
  brush.miterLimit = Number(styles.strokeMiterlimit);
  const told = Number(part.getAttribute('pathLength'));
  const share = part instanceof SVGGeometryElement && told > 0 ? part.getTotalLength() / told : 1;
  brush.setLineDash(lengths(styles.strokeDasharray).map((dash) => dash * share));
  brush.lineDashOffset = (Number.parseFloat(styles.strokeDashoffset) || 0) * share;
}

function paintShape(
  on: Painter,
  shape: SVGGraphicsElement,
  outline: Path2D,
  page: PaintPage,
): void {
  const styles = getComputedStyle(shape);
  if (styles.visibility !== 'visible') {
    return;
  }
  const box = boxOf(shape);
  const fill = (): void => {
    paintWith(on, shape, styles.fill, box, page, (brush, colour) => {
      brush.save();
      brush.globalAlpha *= Number(styles.fillOpacity);
      brush.fillStyle = colour;
      brush.fill(outline, styles.fillRule as CanvasFillRule);
      brush.restore();
    });
  };
  const line = (): void => {
    if (!(Number.parseFloat(styles.strokeWidth) > 0)) {
      return;
    }
    paintWith(on, shape, styles.stroke, box, page, (brush, colour) => {
      brush.save();
      brush.globalAlpha *= Number(styles.strokeOpacity);
      brush.strokeStyle = colour;
      setLine(brush, styles, shape);
      if (styles.getPropertyValue('vector-effect') === 'non-scaling-stroke') {
        const placed = new Path2D();
        placed.addPath(outline, shape.getScreenCTM() ?? undefined);
        on.onPage().stroke(placed);
      } else {
        brush.stroke(outline);
      }
      brush.restore();
    });
  };
  for (const paint of styles.paintOrder.startsWith('stroke') ? [line, fill] : [fill, line]) {
    paint();
  }
}

/** The letters of a text as a browser counts them: without the blanks that it leaves out. */
function countedLetters(root: SVGTextContentElement): { letter: string; from: Element }[] {
  const all: { letter: string; from: Element }[] = [];
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
    const from = text.parentElement;
    if (from === null || from.matches('title, desc')) {
      continue;
    }
    const kept = /^(pre|break-spaces)/.test(getComputedStyle(from).whiteSpace);
    for (const letter of (text as Text).data.split('')) {
      const blank = /[ \t\n\r\f]/.test(letter);
      if (kept || !blank) {
        all.push({ letter: blank ? ' ' : letter, from });
      } else if (all.length > 0 && all.at(-1)?.letter !== ' ') {
        all.push({ letter: ' ', from });
      }
    }
  }
  while (all.at(-1)?.letter === ' ' && all.length > root.getNumberOfChars()) {
    all.pop();
  }
  return all;
}

interface Run {
  text: string;
  readonly from: SVGGraphicsElement;
  readonly x: number;
  readonly y: number;
  readonly turn: number;
  /** How far below that place its letters stand. */
  readonly lower: number;
}

/** The words of a text, each with its place. */
function runsOf(root: SVGTextContentElement, brush: CanvasRenderingContext2D): Run[] {
  const letters = countedLetters(root);
  if (letters.length !== root.getNumberOfChars()) {
    return cannot('a text whose letters cannot be told apart');
  }
  const ascents = new Map<Element, number>();
  const ascentOf = (element: Element): number => {
    let ascent = ascents.get(element);
    if (ascent === undefined) {
      brush.save();
      useFont(brush, getComputedStyle(element));
      ascent = brush.measureText('x').fontBoundingBoxAscent;
      brush.restore();
      ascents.set(element, ascent);
    }
    return ascent;
  };
  const runs: Run[] = [];
  let run: Run | undefined;
  letters.forEach(({ letter, from }, at) => {
    if (letter === ' ') {
      run = undefined;
      return;
    }
    // The second half of a letter that takes two has the place of the first.
    if (/[\udc00-\udfff]/.test(letter) && run !== undefined) {
      run.text += letter;
      return;
    }
    const { x, y } = root.getStartPositionOfChar(at);
    // That place knows nothing of a line of text that is set higher or lower, but the box of a letter does.
    const lower = root.getExtentOfChar(at).y + ascentOf(from) - y;
    const turn = root.getRotationOfChar(at);
    const before = at === 0 ? undefined : root.getEndPositionOfChar(at - 1);
    const goesOn =
      run?.from === from &&
      before !== undefined &&
      turn === 0 &&
      run.turn === 0 &&
      Math.hypot(before.x - x, before.y - y) < 0.3;
    if (goesOn && run !== undefined) {
      run.text += letter;
    } else {
      run = {
        text: letter,
        from: from as SVGGraphicsElement,
        x,
        y,
        turn,
        lower: turn === 0 ? lower : 0,
      };
      runs.push(run);
    }
  });
  return runs;
}

function paintSvgText(on: Painter, root: SVGTextContentElement, page: PaintPage): void {
  if (root.getNumberOfChars() === 0) {
    return;
  }
  const box = boxOf(root);
  for (const run of runsOf(root, on.brush)) {
    const styles = getComputedStyle(run.from);
    if (styles.visibility !== 'visible') {
      continue;
    }
    const put = (brush: CanvasRenderingContext2D, write: () => void): void => {
      brush.save();
      useFont(brush, styles);
      brush.translate(run.x, run.y + run.lower);
      brush.rotate((run.turn * Math.PI) / 180);
      write();
      brush.restore();
    };
    const fill = (): void => {
      paintWith(on, root, styles.fill, box, page, (brush, colour) => {
        put(brush, () => {
          brush.globalAlpha *=
            Number(styles.fillOpacity) * (run.from === root ? 1 : Number(styles.opacity));
          brush.fillStyle = colour;
          brush.fillText(run.text, 0, 0);
          if (styles.textDecorationLine.includes('underline')) {
            const size = Number.parseFloat(styles.fontSize);
            brush.fillRect(
              0,
              size * 0.1,
              brush.measureText(run.text).width,
              Math.max(1, size / 14),
            );
          }
        });
      });
    };
    const line = (): void => {
      if (Number.parseFloat(styles.strokeWidth) > 0) {
        paintWith(on, root, styles.stroke, box, page, (brush, colour) => {
          put(brush, () => {
            brush.globalAlpha *= Number(styles.strokeOpacity);
            brush.strokeStyle = colour;
            setLine(brush, styles, run.from);
            brush.strokeText(run.text, 0, 0);
          });
        });
      }
    };
    for (const paint of styles.paintOrder.startsWith('stroke') ? [line, fill] : [fill, line]) {
      paint();
    }
  }
}

/** A page inside of a drawing is laid out on its own, and then painted where the drawing has it. */
function paintPageInside(on: Painter, holder: SVGForeignObjectElement, page: PaintPage): void {
  const place = document.createElement('div');
  const { width, height } = holder.getBBox();
  keepStyles(holder, place);
  place.append(
    ...[...holder.childNodes].map((part) =>
      part instanceof Element ? copyWithLook(part) : part.cloneNode(),
    ),
  );
  Object.assign(place.style, {
    position: 'absolute',
    display: 'block',
    left: '0',
    top: '0',
    margin: '0',
    transform: 'none',
    opacity: '1',
    width: `${String(width)}px`,
    height: `${String(height)}px`,
  });
  document.body.append(place);
  const { left, top } = place.getBoundingClientRect();
  const { x, y } = holder.getBBox();
  const own = DOMMatrix.fromMatrix(holder.getScreenCTM() ?? undefined);
  page(on.turned(own.translate(x - left, y - top)), place);
  place.remove();
}

/** What a part of a drawing lets through of another one: the lighter, the more. */
function maskWith(
  part: SVGGraphicsElement,
  mask: SVGMaskElement,
  page: PaintPage,
): (own: Painter) => void {
  return (own) => {
    const { canvas } = own.brush;
    const sheet = document.createElement('canvas');
    sheet.width = canvas.width;
    sheet.height = canvas.height;
    const brush = sheet.getContext('2d');
    if (brush === null) {
      return cannot('a mask');
    }
    const box = boxOf(part);
    const shares = mask.maskContentUnits.baseVal === SVGUnitTypes.SVG_UNIT_TYPE_OBJECTBOUNDINGBOX;
    const units = shares
      ? new DOMMatrix([box.width, 0, 0, box.height, box.x, box.y])
      : new DOMMatrix();
    const group = makeGroup(
      ownMatrix(part).multiply(units),
      ...[...mask.children].map((one) => copyWithLook(one)),
    );
    part.after(group);
    paintDrawing(own.withBrush(brush), group, page);
    group.remove();
    if (getComputedStyle(mask).getPropertyValue('mask-type') !== 'alpha') {
      const pixels = brush.getImageData(0, 0, sheet.width, sheet.height);
      const { data } = pixels;
      for (let at = 0; at < data.length; at += 4) {
        const light =
          0.2126 * (data[at] ?? 0) + 0.7152 * (data[at + 1] ?? 0) + 0.0722 * (data[at + 2] ?? 0);
        data[at + 3] = ((data[at + 3] ?? 0) * light) / 255;
      }
      brush.putImageData(pixels, 0, 0);
    }
    own.brush.resetTransform();
    own.brush.globalCompositeOperation = 'destination-in';
    own.brush.drawImage(sheet, 0, 0);
  };
}

/** Paints one part of a drawing, with all that is in it. */
export function paintDrawing(on: Painter, part: Element, page: PaintPage): void {
  if (!(part instanceof SVGGraphicsElement) || part.matches(NOT_SEEN)) {
    return;
  }
  const styles = getComputedStyle(part);
  if (styles.display === 'none') {
    return;
  }
  const outline = outlineOf(part);
  const simple =
    outline !== undefined &&
    [styles.fill, styles.stroke].filter((one) => one !== 'none').length <= 1;
  const mask = named(styles.maskImage) ?? named(styles.getPropertyValue('mask'));
  layered(
    on,
    part,
    styles,
    { simple, ...(mask instanceof SVGMaskElement ? { then: maskWith(part, mask, page) } : {}) },
    (own) => {
      const { brush } = own;
      brush.save();
      const clip = clipOf(styles, boxOf(part));
      if (clip !== undefined) {
        own.within(part).clip(clip, 'nonzero');
      }
      if (outline !== undefined) {
        paintShape(own, part, outline, page);
      } else if (part instanceof SVGTextContentElement) {
        paintSvgText(own, part, page);
      } else if (part instanceof SVGForeignObjectElement) {
        paintPageInside(own, part, page);
      } else {
        const cut = cutTo.get(part);
        if (cut !== undefined) {
          own.within(part).clip(rectangle(...cut));
        }
        if (
          part instanceof SVGSVGElement &&
          part.ownerSVGElement !== null &&
          styles.overflow !== 'visible'
        ) {
          const outer = part.parentElement;
          if (outer instanceof SVGGraphicsElement) {
            const { x, y, width, height } = part;
            own
              .within(outer)
              .clip(
                rectangle(
                  x.animVal.value,
                  y.animVal.value,
                  width.animVal.value,
                  height.animVal.value,
                ),
              );
          }
        }
        for (const child of part.children) {
          paintDrawing(own, child, page);
        }
      }
      brush.restore();
    },
  );
}

function rectangle(x: number, y: number, width: number, height: number): Path2D {
  const path = new Path2D();
  path.rect(x, y, width, height);
  return path;
}
