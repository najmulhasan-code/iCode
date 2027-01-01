import { type Colour, asText, contrast, mix, readColour } from './colour';

/**
 * Makes sure that every text of a picture can be read on what lies under it.
 * A model chooses colours without seeing them, and it cannot know whether the
 * theme is dark or light. A text with too little contrast gets one of the two
 * inks of the chat; every other colour stays as it was chosen.
 */

/** Below this, text of the usual size is hard to read; themes of high contrast ask for more. */
const LEAST = 4.5;
const LEAST_HIGH = 7;

/** Something with a colour of its own that text can lie on. */
interface Ground {
  readonly element: Element;
  readonly box: DOMRect;
  readonly colour: Colour;
}

const COLOUR = /rgba?\([^)]*\)|#[\da-f]{3,8}\b/gi;

/** The colour halfway through a gradient. */
function middleOf(colours: readonly Colour[]): Colour | undefined {
  const first = colours[0];
  return first === undefined
    ? undefined
    : colours.slice(1).reduce((all, one, at) => mix(one, all, 1 / (at + 2)), first);
}

function fillOf(element: SVGElement, styles: CSSStyleDeclaration): Colour | undefined {
  const { fill } = styles;
  const name = /^url\("?#([^")]+)"?\)/.exec(fill)?.[1];
  if (name !== undefined) {
    const stops = element.ownerDocument.getElementById(name)?.querySelectorAll('stop') ?? [];
    return middleOf([...stops].map((stop) => readColour(getComputedStyle(stop).stopColor)));
  }
  return fill === 'none' || fill === '' ? undefined : readColour(fill);
}

const SHAPES = 'rect, circle, ellipse, polygon, path';

function groundOf(element: Element): Ground | undefined {
  const styles = getComputedStyle(element);
  if (styles.visibility === 'hidden') {
    return undefined;
  }
  let colour: Colour | undefined;
  let solid = Number(styles.opacity);
  if (element instanceof SVGElement) {
    // What only gives its form to something else is not seen itself.
    if (!element.matches(SHAPES) || element.closest('defs, marker, clipPath, mask, pattern')) {
      return undefined;
    }
    colour = fillOf(element, styles);
    solid *= Number(styles.fillOpacity);
  } else {
    const gradient = styles.backgroundImage.match(COLOUR)?.map(readColour) ?? [];
    colour = middleOf(gradient) ?? readColour(styles.backgroundColor);
  }
  const box = element.getBoundingClientRect();
  return colour === undefined || colour.a * solid < 0.05 || box.width === 0 || box.height === 0
    ? undefined
    : { element, box, colour: { ...colour, a: colour.a * solid } };
}

function covers({ element, box }: Ground, x: number, y: number): boolean {
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) {
    return false;
  }
  if (!(element instanceof SVGGeometryElement)) {
    return true;
  }
  const back = element.getScreenCTM()?.inverse();
  return back === undefined || element.isPointInFill(new DOMPoint(x, y).matrixTransform(back));
}

type Written = HTMLElement | SVGElement;

/** The elements that hold text themselves, in the order they are painted in. */
export function textsOf(root: Element): Written[] {
  return [...root.querySelectorAll<Written>('*')].filter(
    (element) =>
      !element.matches('style, title, desc') &&
      [...element.childNodes].some(
        (part) => part.nodeType === Node.TEXT_NODE && part.textContent?.trim() !== '',
      ),
  );
}

/** A text, with what was found about it. */
export interface Read {
  readonly text: Written;
  /** The colour that lies under it. */
  readonly under: Colour;
  /** Whether it is wider than the shape it stands on. */
  readonly spills: boolean;
}

export function makeReadable(
  root: Element,
  look: { readonly ground: Colour; readonly ink: Colour; readonly high: boolean },
): Read[] {
  const { ground, ink, high } = look;
  const grounds = [...root.querySelectorAll('*')].flatMap((element) => groundOf(element) ?? []);
  return textsOf(root).map((text) => {
    const box = text.getBoundingClientRect();
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    let under = ground;
    let room = Number.POSITIVE_INFINITY;
    for (const one of grounds) {
      // What is painted later lies over the text, and does not carry it.
      const before =
        one.element === text ||
        (one.element.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      if (before && covers(one, x, y)) {
        under = mix(one.colour, under, one.colour.a);
        room = one.element === text ? room : one.box.width;
      }
    }
    const read = { text, under, spills: box.width > room };
    const styles = getComputedStyle(text);
    const drawn = text instanceof SVGElement;
    const colour = drawn ? fillOf(text, styles) : readColour(styles.color);
    if (colour === undefined) {
      return read;
    }
    const seen = mix(colour, under, colour.a);
    if (contrast(seen, under) < (high ? LEAST_HIGH : LEAST)) {
      const better = contrast(ink, under) >= contrast(ground, under) ? ink : ground;
      text.style.setProperty(drawn ? 'fill' : 'color', asText(better), 'important');
    }
    return read;
  });
}
