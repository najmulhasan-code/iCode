import { cannot } from './cannot';
import { splitOutside } from './gradient';

/**
 * Makes a picture that lies on the page plain: what only a browser makes of
 * its markup, such as copies, arrow heads and content from a stylesheet,
 * becomes elements of its own. They look the same, and can be read one by one.
 */

const SVG = 'http://www.w3.org/2000/svg';

export type Styled = HTMLElement | SVGElement;

function isStyled(element: Element | undefined): element is Styled {
  return element instanceof HTMLElement || element instanceof SVGElement;
}

/** The part of the picture that an address such as `url("#name")` names. */
export function named(address: string): Element | undefined {
  const name = /^(?:url\(["']?)?#([^"')]+)/.exec(address)?.[1];
  return name === undefined ? undefined : (document.getElementById(name) ?? undefined);
}

/** Writes every style that counts for an element into its copy. */
export function keepStyles(from: Element, to: Styled, pseudo?: string): void {
  const styles = getComputedStyle(from, pseudo);
  for (const name of styles) {
    to.style.setProperty(name, styles.getPropertyValue(name));
  }
}

/** Copies elements with the look they have where they stand now, whatever surrounds the copy. */
export function copyWithLook(from: Element, line?: CSSStyleDeclaration): Styled {
  const copy = from.cloneNode(true) as Styled;
  const originals = [from, ...from.querySelectorAll('*')];
  [copy, ...copy.querySelectorAll('*')].forEach((one, at) => {
    const original = originals[at];
    if (original !== undefined && isStyled(one)) {
      keepStyles(original, one);
      for (const name of ['fill', 'stroke'] as const) {
        const own = one.style[name];
        if (line !== undefined && own.startsWith('context-')) {
          one.style[name] = own === 'context-fill' ? line.fill : line.stroke;
        }
      }
      one.removeAttribute('id');
      one.removeAttribute('data-own');
    }
  });
  return copy;
}

function make(name: string, attributes: Record<string, string | number> = {}): SVGElement {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, String(value));
  }
  return element;
}

export const makeGroup = (matrix: DOMMatrix, ...inside: Node[]): SVGGElement => {
  const { a, b, c, d, e, f } = matrix;
  const group = make('g', { transform: `matrix(${[a, b, c, d, e, f].join(' ')})` });
  group.append(...inside);
  return group as SVGGElement;
};

/** Puts what is copied in the place of each copy. */
function writeOutCopies(): void {
  for (const use of document.body.querySelectorAll('use')) {
    const original = named(use.href.baseVal);
    if (original === undefined) {
      use.remove();
      continue;
    }
    const outer = make('g');
    for (const { name, value } of use.attributes) {
      if (!/^(x|y|width|height|id|href|xlink:href)$/.test(name)) {
        outer.setAttribute(name, value);
      }
    }
    const [x, y] = [use.x.baseVal.value, use.y.baseVal.value];
    let copy = original.cloneNode(true) as Element;
    if (original.matches('symbol, svg')) {
      const size = (name: 'width' | 'height'): string =>
        use.getAttribute(name) ?? original.getAttribute(name) ?? '100%';
      const nested = make('svg', { width: size('width'), height: size('height') });
      for (const name of ['viewBox', 'preserveAspectRatio', 'class', 'data-own']) {
        const value = original.getAttribute(name);
        if (value !== null) {
          nested.setAttribute(name, value);
        }
      }
      nested.append(...copy.childNodes);
      copy = nested;
    }
    copy.removeAttribute('id');
    outer.append(makeGroup(new DOMMatrix([1, 0, 0, 1, x, y]), copy));
    use.replaceWith(outer);
  }
}

/** The words that a stylesheet puts before or after an element. */
function wordsOf(content: string, element: Element): string {
  return splitOutside(content.replace(/ \/ .*$/, ''), /\s/)
    .map((part) => {
      const attribute = /^attr\(([\w-]+)\)$/.exec(part)?.[1];
      return attribute !== undefined
        ? (element.getAttribute(attribute) ?? '')
        : part.startsWith('"')
          ? part
              .slice(1, -1)
              .replace(/\\([\da-f]{1,6}) ?|\\(.)/gi, (_, code?: string, letter = '') =>
                code === undefined
                  ? String(letter)
                  : String.fromCodePoint(Number.parseInt(code, 16)),
              )
          : cannot('content that is counted or loaded');
    })
    .join('');
}

function writeOutContent(): void {
  const found = [document.body, ...document.body.querySelectorAll('*')].flatMap((element) =>
    element instanceof HTMLElement
      ? (['::before', '::after'] as const).flatMap((pseudo) => {
          const styles = getComputedStyle(element, pseudo);
          if (/^(none|normal|)$/.test(styles.content) || styles.display === 'none') {
            return [];
          }
          const part = document.createElement('span');
          part.textContent = wordsOf(styles.content, element);
          keepStyles(element, part, pseudo);
          return [{ element, part, first: pseudo === '::before' }];
        })
      : [],
  );
  const none = document.createElement('style');
  none.textContent = '.plain::before,.plain::after{content:none!important}';
  document.body.append(none);
  for (const { element, part, first } of found) {
    element.classList.add('plain');
    if (first) {
      element.prepend(part);
    } else {
      element.append(part);
    }
  }
}

/** A field keeps its words apart from the page, where nothing can read their place. */
function writeOutFields(): void {
  for (const field of document.body.querySelectorAll('input, textarea, select, progress, meter')) {
    const plain =
      field instanceof HTMLTextAreaElement ||
      field instanceof HTMLSelectElement ||
      (field instanceof HTMLInputElement &&
        /^(text|search|email|url|tel|number|password|button|submit|reset)$/.test(field.type));
    if (!plain) {
      cannot('a control of a form');
    }
    const part = document.createElement('span');
    keepStyles(field, part);
    const { value } = field;
    const empty = value === '' && !(field instanceof HTMLSelectElement);
    part.textContent =
      field instanceof HTMLSelectElement
        ? (field.selectedOptions[0]?.text ?? '')
        : empty
          ? field.placeholder
          : field.type === 'password'
            ? '\u2022'.repeat(value.length)
            : value;
    if (empty) {
      part.style.color = getComputedStyle(field, '::placeholder').color;
    }
    if (part.style.display === 'inline') {
      part.style.display = 'inline-block';
    }
    if (!(field instanceof HTMLTextAreaElement)) {
      part.style.lineHeight = getComputedStyle(field).height;
    }
    field.replaceWith(part);
  }
}

/** The points of a line where an arrow head can stand, each with the direction there. */
function endsOf(line: SVGGeometryElement): { x: number; y: number; angle: number }[] {
  const towards = (from: DOMPoint, to: DOMPoint): number =>
    (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
  const length = line.getTotalLength();
  const small = Math.min(0.1, length / 10);
  const at = (place: number): DOMPoint => line.getPointAtLength(place);
  return [
    { x: at(0).x, y: at(0).y, angle: towards(at(0), at(small)) },
    { x: at(length).x, y: at(length).y, angle: towards(at(length - small), at(length)) },
  ];
}

/** The transform that an element has beside those of what surrounds it. */
export function ownMatrix(element: SVGGraphicsElement): DOMMatrix {
  const outer = (element.parentElement as SVGGraphicsElement | null)?.getScreenCTM();
  const all = DOMMatrix.fromMatrix(element.getScreenCTM() ?? undefined);
  return outer === undefined || outer === null
    ? all
    : DOMMatrix.fromMatrix(outer.inverse()).multiply(all);
}

/** How a view box is laid into the room it has, as `preserveAspectRatio` says. */
export function fitted(
  view: { x: number; y: number; width: number; height: number },
  width: number,
  height: number,
  ratio: string,
): DOMMatrix {
  let [across, down] = [width / view.width, height / view.height];
  if (ratio.startsWith('none')) {
    return new DOMMatrix([across, 0, 0, down, -view.x * across, -view.y * down]);
  }
  across = ratio.includes('slice') ? Math.max(across, down) : Math.min(across, down);
  down = across;
  const share = (letter: string): number =>
    ratio.includes(`${letter}Min`) ? 0 : ratio.includes(`${letter}Max`) ? 1 : 0.5;
  return new DOMMatrix([
    across,
    0,
    0,
    down,
    -view.x * across + (width - view.width * across) * share('x'),
    -view.y * down + (height - view.height * down) * share('Y'),
  ]);
}

/** What a group is cut to, in its own units: arrow heads are cut to their box. */
export const cutTo = new WeakMap<Element, readonly [number, number, number, number]>();

function writeOutHeads(): void {
  for (const line of document.body.querySelectorAll<SVGGeometryElement>(
    'path, line, polyline, polygon',
  )) {
    const styles = getComputedStyle(line);
    if (line.closest('defs, marker, clipPath, mask, pattern, symbol') !== null) {
      continue;
    }
    const heads = [styles.markerStart, styles.markerEnd].map(named);
    if (named(styles.markerMid) !== undefined) {
      cannot('marks in the middle of a line');
    }
    if (heads.every((head) => head === undefined)) {
      continue;
    }
    const ends = endsOf(line);
    const own = ownMatrix(line);
    const groups = heads.flatMap((head, at) => {
      const end = ends[at];
      if (!(head instanceof SVGMarkerElement) || end === undefined) {
        return [];
      }
      const turn = head.getAttribute('orient') ?? '0';
      const angle = turn.startsWith('auto')
        ? end.angle + (turn === 'auto-start-reverse' && at === 0 ? 180 : 0)
        : Number.parseFloat(turn) || 0;
      const thick =
        head.markerUnits.baseVal === SVGMarkerElement.SVG_MARKERUNITS_STROKEWIDTH
          ? Number.parseFloat(styles.strokeWidth)
          : 1;
      const [width, height] = [head.markerWidth.baseVal.value, head.markerHeight.baseVal.value];
      const view = head.viewBox.baseVal;
      const fit =
        view.width > 0 && view.height > 0
          ? fitted(view, width, height, head.getAttribute('preserveAspectRatio') ?? '')
          : new DOMMatrix();
      const point = new DOMPoint(head.refX.baseVal.value, head.refY.baseVal.value).matrixTransform(
        fit,
      );
      const place = own
        .multiply(new DOMMatrix([1, 0, 0, 1, end.x, end.y]))
        .rotate(angle)
        .scale(thick)
        .translate(-point.x, -point.y);
      const inner = makeGroup(fit, ...[...head.children].map((part) => copyWithLook(part, styles)));
      const group = makeGroup(place, inner);
      if (getComputedStyle(head).overflow !== 'visible') {
        cutTo.set(group, [0, 0, width, height]);
      }
      return [group];
    });
    line.style.setProperty('marker', 'none', 'important');
    line.after(...groups);
  }
}

/** A picture that moves is taken at a moment when what comes into sight is there. */
export function holdStill(): void {
  for (const movement of document.getAnimations()) {
    const { endTime } = movement.effect?.getComputedTiming() ?? {};
    if (typeof endTime === 'number' && Number.isFinite(endTime)) {
      movement.finish();
    } else {
      movement.pause();
    }
  }
  for (const svg of document.body.querySelectorAll('svg')) {
    if (
      svg.ownerSVGElement === null &&
      svg.querySelector('animate, animateTransform, animateMotion, set')
    ) {
      svg.pauseAnimations();
      svg.setCurrentTime(10);
    }
  }
}

export function makePlain(): void {
  holdStill();
  writeOutCopies();
  writeOutFields();
  writeOutContent();
  writeOutHeads();
}
