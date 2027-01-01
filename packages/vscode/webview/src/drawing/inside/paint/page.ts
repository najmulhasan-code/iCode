import type { Box } from './box';
import { insideOf, paintBox, paintGround } from './box';
import { cannot } from './cannot';
import { paintDrawing } from './drawing';
import { layered } from './effects';
import { clipOf } from './form';
import { lengthOf } from './gradient';
import type { Painter } from './painter';
import { paintMarker, paintText } from './text';

/** Paints a page of HTML as a browser has laid it out: each box, each word, in the order they lie. */

/** Whether an element is painted as a whole, apart from what surrounds it. */
function isApart(element: Element, styles: CSSStyleDeclaration): boolean {
  const { position, zIndex } = styles;
  const parent = element.parentElement;
  return (
    position !== 'static' ||
    styles.transform !== 'none' ||
    styles.rotate !== 'none' ||
    styles.scale !== 'none' ||
    styles.translate !== 'none' ||
    Number(styles.opacity) < 1 ||
    styles.filter !== 'none' ||
    styles.mixBlendMode !== 'normal' ||
    styles.clipPath !== 'none' ||
    (zIndex !== 'auto' && parent !== null && /flex|grid/.test(getComputedStyle(parent).display))
  );
}

interface Apart {
  readonly element: HTMLElement;
  readonly level: number;
  readonly clips: readonly Path2D[];
}

function boxOf(element: Element): Box {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left, y: top, width, height };
}

/** The form that an element cuts what is in it to, if it does. */
function cutOf(element: HTMLElement, styles: CSSStyleDeclaration): Path2D | undefined {
  return styles.overflow === 'visible' || styles.display === 'inline' || element === document.body
    ? undefined
    : insideOf(styles, boxOf(element));
}

/** What lies apart inside of an element, with what each is cut to by those between them. */
function partsApart(within: Element, clips: readonly Path2D[] = []): Apart[] {
  return [...within.children].flatMap((element): Apart[] => {
    if (!(element instanceof HTMLElement)) {
      return [];
    }
    const styles = getComputedStyle(element);
    if (styles.display === 'none') {
      return [];
    }
    if (isApart(element, styles)) {
      const level = styles.zIndex === 'auto' ? 0 : Number(styles.zIndex);
      // What is placed freely is cut only by what it is placed in.
      return [{ element, level, clips: styles.position === 'absolute' ? [] : clips }];
    }
    const cut = cutOf(element, styles);
    return partsApart(element, cut === undefined ? clips : [...clips, cut]);
  });
}

/** The transform of an element, all its parts together, or undefined for none. */
function transformOf(styles: CSSStyleDeclaration, { width, height }: Box): DOMMatrix | undefined {
  const { transform, rotate, scale, translate } = styles;
  if ([transform, rotate, scale, translate].every((one) => one === 'none')) {
    return undefined;
  }
  const [across = '0px', down = '0px'] = translate === 'none' ? [] : translate.split(' ');
  const [wide = '1', high = wide] = scale === 'none' ? [] : scale.split(' ');
  if (rotate.split(' ').length > 1 || styles.perspective !== 'none') {
    cannot('parts turned in space');
  }
  const matrix = new DOMMatrix()
    .translate(lengthOf(across, width), lengthOf(down, height))
    .rotate(rotate === 'none' ? 0 : Number.parseFloat(rotate))
    .scale(Number(wide), Number(high))
    .multiply(transform === 'none' ? new DOMMatrix() : new DOMMatrix(transform));
  return matrix.is2D ? matrix : cannot('parts turned in space');
}

function paintOwnBox(on: Painter, element: HTMLElement, styles: CSSStyleDeclaration): void {
  if (styles.visibility !== 'visible' || styles.display === 'contents') {
    return;
  }
  const inline = styles.display === 'inline';
  const boxes = inline
    ? [...element.getClientRects()].map(({ left, top, width, height }) => ({
        x: left,
        y: top,
        width,
        height,
      }))
    : [boxOf(element)];
  for (const box of boxes) {
    if (box.width > 0 || box.height > 0) {
      paintBox(on.onPage(), styles, box, on.scale);
    }
  }
  if (styles.backgroundClip.includes('text')) {
    // Its ground is seen through its letters only.
    on.layer(
      element,
      {
        then: (own) => {
          const sheet = document.createElement('canvas');
          sheet.width = own.brush.canvas.width;
          sheet.height = own.brush.canvas.height;
          const brush = sheet.getContext('2d');
          if (brush === null) {
            return cannot('letters with a ground');
          }
          brush.setTransform(own.matrix);
          const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
            paintText(brush, text as Text, '#000');
          }
          own.brush.resetTransform();
          own.brush.globalCompositeOperation = 'destination-in';
          own.brush.drawImage(sheet, 0, 0);
        },
      },
      (own) => {
        for (const box of boxes) {
          paintGround(own.onPage(), styles, box, own.scale);
        }
      },
    );
  }
}

/** Paints what is in an element and does not lie apart. */
function paintInside(on: Painter, element: Element): void {
  for (const part of element.childNodes) {
    if (part instanceof Text) {
      paintText(on.onPage(), part);
    } else if (part instanceof SVGSVGElement) {
      paintSvgBox(on, part);
    } else if (part instanceof HTMLElement) {
      const styles = getComputedStyle(part);
      if (styles.display !== 'none' && !isApart(part, styles)) {
        paintElement(on, part, styles, () => {
          paintInside(on, part);
        });
      }
    }
  }
}

function paintElement(
  on: Painter,
  element: HTMLElement,
  styles: CSSStyleDeclaration,
  inside: () => void,
): void {
  if (styles.maskImage !== 'none') {
    cannot('a mask');
  }
  paintOwnBox(on, element, styles);
  if (styles.display === 'list-item') {
    paintMarker(on.onPage(), element);
  }
  const { brush } = on;
  const cut = cutOf(element, styles);
  brush.save();
  if (cut !== undefined) {
    on.onPage().clip(cut);
  }
  inside();
  brush.restore();
}

/** A drawing in a page has a box, as every element has. */
function paintSvgBox(on: Painter, svg: SVGSVGElement): void {
  const styles = getComputedStyle(svg);
  if (styles.display === 'none') {
    return;
  }
  const { brush } = on;
  paintBox(on.onPage(), styles, boxOf(svg), on.scale);
  brush.save();
  if (styles.overflow !== 'visible') {
    on.onPage().clip(insideOf(styles, boxOf(svg)));
  }
  paintDrawing(on, svg, paintPage);
  brush.restore();
}

/** Paints an element as a whole, with what lies apart in it below and above the rest. */
export function paintPage(on: Painter, element: HTMLElement): void {
  const styles = getComputedStyle(element);
  if (styles.display === 'none') {
    return;
  }
  const before = transformOf(styles, boxOf(element));
  let painter = on;
  if (before !== undefined) {
    // It is laid out straight, and the canvas is turned for it.
    const [across = '0px', down = '0px'] = styles.transformOrigin.split(' ');
    element.style.setProperty('transform', 'translate(0px)', 'important');
    for (const name of ['rotate', 'scale', 'translate']) {
      element.style.setProperty(name, 'none', 'important');
    }
    const box = boxOf(element);
    const [x, y] = [box.x + Number.parseFloat(across), box.y + Number.parseFloat(down)];
    painter = on.turned(new DOMMatrix([1, 0, 0, 1, x, y]).multiply(before).translate(-x, -y));
  }
  layered(painter, element, styles, { simple: false }, (own) => {
    const { brush } = own;
    brush.save();
    const clip = clipOf(styles, boxOf(element));
    if (clip !== undefined) {
      own.onPage().clip(clip);
    }
    paintElement(own, element, styles, () => {
      const apart = partsApart(element).sort((one, other) => one.level - other.level);
      const paint = (parts: readonly Apart[]): void => {
        for (const part of parts) {
          brush.save();
          for (const cut of part.clips) {
            own.onPage().clip(cut);
          }
          paintPage(own, part.element);
          brush.restore();
        }
      };
      paint(apart.filter(({ level }) => level < 0));
      paintInside(own, element);
      paint(apart.filter(({ level }) => level >= 0));
    });
    brush.restore();
  });
}
