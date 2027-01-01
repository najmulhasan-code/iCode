import { copyWithLook, holdStill, keepStyles, ownMatrix, writeOutContent } from './standAlone';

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
  const blend = styles.mixBlendMode;
  const { isolation } = styles;
  return () => {
    for (const [name, value] of look) {
      if (value === undefined) {
        part.removeAttribute(name);
      } else {
        part.setAttribute(name, value);
      }
    }
    // These two have no attribute of their own.
    if (blend !== 'normal') {
      part.style.mixBlendMode = blend;
    }
    if (isolation !== 'auto') {
      part.style.isolation = isolation;
    }
  };
}

/** What can name a file elsewhere and is no link of SVG: a browser would load it from the saved file. */
const LEADS_OUT = /^(background|srcset|srcdoc|poster|formaction|ping|cite|longdesc|lowsrc)$/i;

/** Takes away what only the page needs, what leads out of the file, and what `spent` names. */
function tidy(root: Element, ...spent: string[]): void {
  for (const part of [root, ...root.querySelectorAll('*')]) {
    for (const { name } of [...part.attributes]) {
      if (
        /^(on|data-|aria-|class$|role$|tabindex$)/i.test(name) ||
        LEADS_OUT.test(name) ||
        spent.includes(name)
      ) {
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
  place.style.margin = '0';
  holder.append(place);
  return holder;
}

/**
 * Leaves out every style that a plain element of its kind has anyway. The
 * browser draws a field or a button of its own only while its ground and its
 * border have no style written.
 */
function dropUsual(parts: readonly (HTMLElement | SVGElement)[]): void {
  const usual = new Map<string, (name: string) => string>();
  const apart = document.createElement('div');
  apart.style.setProperty('all', 'initial', 'important');
  apart.style.setProperty('color-scheme', getComputedStyle(document.body).colorScheme, 'important');
  document.body.append(apart);
  // No style of the picture may reach the plain elements.
  const sheets = [...document.styleSheets].filter((sheet) => !sheet.disabled);
  for (const sheet of sheets) {
    sheet.disabled = true;
  }
  for (const part of parts) {
    const plain = document.createElementNS(part.namespaceURI, part.localName);
    for (const name of ['type', 'disabled']) {
      if (part.hasAttribute(name)) {
        plain.setAttribute(name, part.getAttribute(name) ?? '');
      }
    }
    const kind = plain.outerHTML;
    const known = usual.get(kind) ?? lookIn(apart, plain);
    usual.set(kind, known);
    const ink = part.style.color;
    for (const name of [...part.style]) {
      const value = part.style.getPropertyValue(name);
      if (name === '-webkit-text-fill-color') {
        // Said as a colour, it would reach the pale words of an empty field too.
        part.style.setProperty(name, value === ink ? 'currentcolor' : value);
      } else if (
        // What is handed down has to be written: around this element it can be another one.
        !HANDED.test(name) &&
        (value === known(name) || (value === ink && known(name) === known('color')))
      ) {
        part.style.removeProperty(name);
      }
    }
  }
  for (const sheet of sheets) {
    sheet.disabled = false;
  }
  apart.remove();
}

/** Puts a plain element there, and gives what reads a style of it. */
function lookIn(apart: Element, plain: Element): (name: string) => string {
  apart.append(plain);
  const styles = getComputedStyle(plain);
  const known = new Map<string, string>();
  return (name) => {
    const value = known.get(name) ?? styles.getPropertyValue(name);
    known.set(name, value);
    return value;
  };
}

const HANDED =
  /^(color|font|line-height|letter|word|text|white-space|visibility|list|direction|border-(collapse|spacing)|caption|empty|quotes|tab-size|fill|stroke|cursor|-webkit-text)/;

/** The picture that lies on the page, as the text of an SVG file. */
export function asSvg(width: number, height: number, ground: string): string {
  const { body } = document;
  // The page shows no image, wherever it came from, so the file has none either.
  for (const image of body.querySelectorAll('image, feImage, img')) {
    image.remove();
  }
  holdStill();
  const only = body.children.length === 1 ? body.firstElementChild : null;
  const file = document.createElementNS(SVG, 'svg');
  const paper = document.createElementNS(SVG, 'rect');
  paper.setAttribute('fill', ground);
  if (only instanceof SVGSVGElement) {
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
    tidy(only, 'style');
    for (const write of looks) {
      write();
    }
    for (const { part, copy } of pages) {
      part.replaceWith(copy);
      tidy(copy);
      dropUsual([copy, ...copy.querySelectorAll<HTMLElement | SVGElement>('*')]);
    }
    for (const spent of only.querySelectorAll(`style, ${MOVEMENTS}`)) {
      spent.remove();
    }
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
    writeOutContent();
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
  // A letter that XML does not know would make the whole file unreadable.
  return new XMLSerializer()
    .serializeToString(file)
    .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
}
