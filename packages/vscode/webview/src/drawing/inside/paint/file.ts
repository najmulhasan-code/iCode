import { copyWithLook, holdStill, keepStyles, makePlain, ownMatrix } from './plain';

/**
 * Writes a picture as an SVG file that stands alone. Its look is worked out
 * and written into each part, so the file needs no stylesheet, which many
 * programs do not read. It leads nowhere outside, and nothing in it runs.
 */

const SVG = 'http://www.w3.org/2000/svg';

/** What a part takes from the one around it, and is written only where it differs. */
const HANDED_DOWN = [
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'letter-spacing',
  'word-spacing',
  'text-anchor',
  'visibility',
  'clip-rule',
  'paint-order',
  'marker-start',
  'marker-mid',
  'marker-end',
  'dominant-baseline',
];

/** What each part has for itself, with the value that needs no writing. */
const ITS_OWN: Record<string, string> = {
  opacity: '1',
  display: 'inline',
  'stop-color': 'rgb(0, 0, 0)',
  'stop-opacity': '1',
  'flood-color': 'rgb(0, 0, 0)',
  'flood-opacity': '1',
  'clip-path': 'none',
  mask: 'none',
  filter: 'none',
  'alignment-baseline': 'auto',
  'text-decoration-line': 'none',
  'vector-effect': 'none',
};

/** The sizes that a stylesheet can set as well as an attribute. */
const SIZES: Record<string, readonly string[]> = {
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
};

const MOVEMENTS = 'animate, animateTransform, animateMotion, set';
const NAMES = `defs, symbol, linearGradient, radialGradient, style, title, desc, metadata, ${MOVEMENTS}`;

function forAttribute(value: string): string {
  // The name of a part of the same picture. Anything else leads outside.
  return value.replace(/url\("?(#[^")]*)"?\)/g, 'url($1)');
}

function isInside(value: string): boolean {
  return !/url\(/i.test(value.replace(/url\("?#[^")]*"?\)/g, ''));
}

/** Reads the look of a part, and gives what writes it into the part. */
function lookOf(part: SVGElement, outer: Element | null): () => void {
  const styles = getComputedStyle(part);
  const around = outer === null ? undefined : getComputedStyle(outer);
  const look = new Map<string, string | undefined>();
  const keep = (name: string, value: string): void => {
    look.set(name, value !== '' && isInside(value) ? forAttribute(value) : undefined);
  };
  for (const name of HANDED_DOWN) {
    const value = styles.getPropertyValue(name);
    keep(name, value === around?.getPropertyValue(name) ? '' : value);
  }
  for (const [name, usual] of Object.entries(ITS_OWN)) {
    const value = styles.getPropertyValue(name);
    const plain = value === usual || (name === 'display' && value !== 'none');
    keep(name === 'text-decoration-line' ? 'text-decoration' : name, plain ? '' : value);
  }
  for (const [kind, names] of Object.entries(SIZES)) {
    for (const name of part.matches(kind) ? names : []) {
      const value = styles.getPropertyValue(name);
      if (/^-?[\d.]+px$/.test(value)) {
        look.set(name, value.slice(0, -2));
      }
    }
  }
  const moved = part.querySelector(':scope > :is(animateTransform, animateMotion)') !== null;
  const turned = styles.transform.startsWith('matrix(') && !part.hasAttribute('transform');
  if ((moved || turned) && part instanceof SVGGraphicsElement) {
    // A stylesheet can turn a part around another point: it is written as it comes out.
    const { a, b, c, d, e, f } = ownMatrix(part);
    look.set('transform', `matrix(${[a, b, c, d, e, f].map(String).join(' ')})`);
    look.set('transform-origin', undefined);
  }
  return () => {
    for (const [name, value] of look) {
      if (value === undefined) {
        part.removeAttribute(name);
      } else {
        part.setAttribute(name, value);
      }
    }
  };
}

const TIDY = ['class', 'style', 'data-own', 'role', 'tabindex', 'aria-roledescription'];

function tidy(root: Element): void {
  for (const part of [root, ...root.querySelectorAll('*')]) {
    for (const { name } of [...part.attributes]) {
      if (/^(on|data-|aria-)/i.test(name) || (TIDY.includes(name) && part instanceof SVGElement)) {
        part.removeAttribute(name);
      }
    }
  }
}

/** A page of HTML, laid out as it is now, for inside of an SVG file. */
function pageAsPart(body: HTMLElement, width: number, height: number): SVGElement {
  const holder = document.createElementNS(SVG, 'foreignObject');
  holder.setAttribute('width', String(width));
  holder.setAttribute('height', String(height));
  const place = document.createElement('div');
  // The look is worked out into each part, so a stylesheet has nothing left to say.
  const originals = [body, ...body.querySelectorAll(':not(style)')];
  const styled = originals.map((original) => {
    const copy =
      original === body ? place : (original.cloneNode(false) as HTMLElement | SVGElement);
    keepStyles(original, copy);
    if (copy instanceof HTMLElement && copy.style.backgroundImage.includes('url(')) {
      copy.style.backgroundImage = 'none';
    }
    return copy;
  });
  originals.forEach((original, at) => {
    const copy = styled[at];
    for (const child of original.childNodes) {
      const known = child instanceof Element ? styled[originals.indexOf(child)] : child.cloneNode();
      if (known !== undefined && child.nodeType !== Node.COMMENT_NODE) {
        copy?.append(known);
      }
    }
  });
  dropUsual(styled);
  for (const part of styled) {
    part.removeAttribute('class');
  }
  place.style.margin = '0';
  holder.append(place);
  return holder;
}

/** Leaves out every style that a plain element of its kind has anyway. */
function dropUsual(parts: readonly (HTMLElement | SVGElement)[]): void {
  const usual = new Map<string, Map<string, string>>();
  const apart = document.createElement('div');
  apart.style.setProperty('all', 'initial', 'important');
  document.body.append(apart);
  // No style of the picture may reach the plain elements.
  const sheets = [...document.styleSheets].filter((sheet) => !sheet.disabled);
  for (const sheet of sheets) {
    sheet.disabled = true;
  }
  for (const part of parts) {
    let known = usual.get(part.localName);
    if (known === undefined) {
      const plain = document.createElementNS(part.namespaceURI, part.localName);
      apart.append(plain);
      const styles = getComputedStyle(plain);
      known = new Map([...styles].map((name) => [name, styles.getPropertyValue(name)]));
      usual.set(part.localName, known);
      plain.remove();
    }
    for (const name of [...part.style]) {
      const value = part.style.getPropertyValue(name);
      // What is handed down has to be written: around this element it can be another one.
      if (value === known.get(name) && !HANDED.test(name)) {
        part.style.removeProperty(name);
      }
    }
  }
  for (const sheet of sheets) {
    sheet.disabled = false;
  }
  apart.remove();
}

const HANDED =
  /^(color|font|line-height|letter|word|text|white-space|visibility|list|direction|border-(collapse|spacing)|caption|empty|quotes|tab-size|fill|stroke|cursor|-webkit-text)/;

/** The picture that lies on the page, as the text of an SVG file. */
export function asFile(width: number, height: number, ground: string): string {
  const { body } = document;
  const only = body.children.length === 1 ? body.firstElementChild : null;
  const file = document.createElementNS(SVG, 'svg');
  const paper = document.createElementNS(SVG, 'rect');
  paper.setAttribute('fill', ground);
  if (only instanceof SVGSVGElement) {
    holdStill();
    const pages = [...only.querySelectorAll('foreignObject')].flatMap((holder) => {
      const copies = [...holder.children].map((part) => [part, copyWithLook(part)] as const);
      return copies.map(([part, copy]) => ({ part, copy }));
    });
    const parts = [only, ...only.querySelectorAll<SVGElement>('*')].filter(
      (part) =>
        part instanceof SVGElement &&
        !part.matches(NAMES) &&
        part.closest('foreignObject > *') === null,
    );
    // All of it is read before any is written: a stylesheet can go by what is written on a part.
    const looks = parts.map((part) => lookOf(part, part === only ? null : part.parentElement));
    for (const write of looks) {
      write();
    }
    for (const { part, copy } of pages) {
      part.replaceWith(copy);
      dropUsual([copy, ...copy.querySelectorAll<HTMLElement | SVGElement>('*')]);
    }
    for (const spent of only.querySelectorAll(`style, ${MOVEMENTS}`)) {
      spent.remove();
    }
    tidy(only);
    for (const { name, value } of [...only.attributes]) {
      if (!/^(x|y|width|height|xmlns.*)$/.test(name)) {
        file.setAttribute(name, value);
      }
    }
    const view = only.viewBox.baseVal;
    for (const name of ['x', 'y', 'width', 'height'] as const) {
      paper.setAttribute(name, String(view[name]));
    }
    file.append(paper, ...only.childNodes);
  } else {
    makePlain();
    file.setAttribute('viewBox', `0 0 ${String(width)} ${String(height)}`);
    paper.setAttribute('width', '100%');
    paper.setAttribute('height', '100%');
    const page = pageAsPart(body, width, height);
    for (const spent of page.querySelectorAll(MOVEMENTS)) {
      spent.remove();
    }
    tidy(page);
    file.append(paper, page);
  }
  file.setAttribute('width', String(width));
  file.setAttribute('height', String(height));
  return new XMLSerializer().serializeToString(file);
}
