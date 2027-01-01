import { cannot } from './cannot';
import { lengthOf, splitOutside } from './gradient';
import type { Laid, Painter } from './painter';
import { named } from './plain';

/** What is done to a part as a whole: how solid it is, its filters, and how it mixes. */

/** The numbers of a filter that are lengths, and so grow with the scale. */
const LENGTHS: Record<string, readonly string[]> = {
  feGaussianBlur: ['stdDeviation'],
  feDropShadow: ['dx', 'dy', 'stdDeviation'],
  feOffset: ['dx', 'dy'],
  feMorphology: ['radius'],
  feFlood: [],
  feColorMatrix: [],
  feComponentTransfer: [],
  feComposite: [],
  feBlend: [],
  feMerge: [],
};

let count = 0;

/** A filter of a drawing, made larger. A canvas knows nothing of the scale it is painted in. */
function largerFilter(filter: Element, scale: number): string {
  const larger = filter.cloneNode(true) as Element;
  count += 1;
  larger.id = `larger-${String(count)}`;
  // The part is on a canvas of its own, with room for what its filter adds.
  for (const [name, value] of Object.entries({ x: '0', y: '0', width: '100%', height: '100%' })) {
    larger.setAttribute(name, value);
  }
  for (const name of ['filterUnits', 'primitiveUnits']) {
    larger.removeAttribute(name);
  }
  for (const step of larger.children) {
    const names = LENGTHS[step.tagName];
    if (names === undefined) {
      return cannot('a filter of its own');
    }
    for (const name of names) {
      const numbers = (step.getAttribute(name) ?? '').split(/[\s,]+/).filter((part) => part !== '');
      if (numbers.length > 0) {
        step.setAttribute(name, numbers.map((part) => String(Number(part) * scale)).join(' '));
      }
    }
  }
  filter.after(larger);
  return `url(#${larger.id})`;
}

/** The filters of a style, for a canvas of another scale. */
function filtersFor(text: string, scale: number): string {
  if (text === 'none' || text === '') {
    return 'none';
  }
  return splitOutside(text, /\s/)
    .map((filter) => {
      if (filter.startsWith('url(')) {
        const own = named(filter);
        return own === undefined ? '' : largerFilter(own, scale);
      }
      const [, name = '', inside = ''] = /^([a-z-]+)\((.*)\)$/s.exec(filter) ?? [];
      if (name === 'blur') {
        return `blur(${String(lengthOf(inside === '' ? '0px' : inside, 1) * scale)}px)`;
      }
      if (name === 'drop-shadow') {
        const parts = splitOutside(inside, /\s/).map((part) =>
          /^-?[\d.]+px$/.test(part) ? `${String(Number.parseFloat(part) * scale)}px` : part,
        );
        return `drop-shadow(${parts.join(' ')})`;
      }
      return filter;
    })
    .join(' ')
    .trim();
}

/** Paints a part as a whole when its style asks for that, and right away when it does not. */
export function layered(
  on: Painter,
  part: Element,
  styles: CSSStyleDeclaration,
  { simple, then }: { readonly simple: boolean } & Pick<Laid, 'then'>,
  paint: (on: Painter) => void,
): void {
  const alpha = Number(styles.opacity);
  if (alpha === 0) {
    return;
  }
  const filter = filtersFor(styles.filter, on.scale) || 'none';
  const { mixBlendMode: blend } = styles;
  if (filter === 'none' && blend === 'normal' && then === undefined) {
    if (alpha === 1) {
      paint(on);
      return;
    }
    if (simple) {
      on.brush.save();
      on.brush.globalAlpha *= alpha;
      paint(on);
      on.brush.restore();
      return;
    }
  }
  on.layer(part, { alpha, filter, blend, ...(then === undefined ? {} : { then }) }, paint);
}
