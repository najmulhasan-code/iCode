import createDOMPurify from 'dompurify';
import { COPIED_INTO_FORM, FORMS } from '../frame';

/**
 * Keeps of a picture what can be drawn. No script runs where pictures are
 * shown, whatever is in them, and nothing there can be pressed. What is taken
 * out here would lead elsewhere, or would leave a hole where a file is missing.
 */

/**
 * An address can only name another part of the same picture, and only in the
 * one way that is also the name itself: a browser would read others as well,
 * such as a letter written as its number.
 */
const INSIDE = /^#[^%\s\p{Cc}]+$/u;

const purifier = createDOMPurify(window);

const form = document.createElement('form');

/**
 * The name of a part, as it is in the page. One such as "title" could stand in
 * the way of what a page or a form has under that name, so it is taken away by
 * the purifier, and what points to it would find nothing. It gets another name.
 */
const nameFor = (name: string): string =>
  name in document || name in form ? `${name}-in-picture` : name;

/** The same for every place that points to a part: `url(#title)` or `#title` in an attribute, or a rule. */
const IN_ATTRIBUTES = /#([^\s"'()]+)/g;
const IN_RULES = /#([\w-]+)/g;
const pointsFor = (text: string, places: RegExp): string =>
  text.replace(places, (_all, name: string) => `#${nameFor(name)}`);

/**
 * Rules in which nothing looks like markup, which the purifier would take out
 * with all rules beside it: `'<angle>'` names a kind of value, and `width<9px`
 * compares.
 */
const withoutMarkup = (rules: string): string =>
  rules
    .replace(/<!--|-->/g, '')
    .replace(/<(?=\d)/g, '< ')
    .replace(/<(?=[/\w!])/g, '\\3c ');

purifier.addHook('uponSanitizeElement', (node) => {
  if (!(node instanceof Element)) {
    return;
  }
  if (node.localName === 'style') {
    node.textContent = withoutMarkup(pointsFor(node.textContent, IN_RULES));
  }
  // Beside a remark, a text such as "a <b" would be taken for markup, and go.
  for (const part of [...node.childNodes]) {
    if (part instanceof Comment) {
      part.remove();
    }
  }
});

purifier.addHook('uponSanitizeAttribute', (_element, attribute) => {
  const { attrName, attrValue } = attribute;
  if (attrName === 'id') {
    attribute.attrValue = nameFor(attrValue);
  } else if (/^aria-(?:labelledby|describedby)$/.test(attrName)) {
    attribute.attrValue = attrValue.split(/\s+/).map(nameFor).join(' ');
  } else {
    attribute.attrValue = pointsFor(attrValue, IN_ATTRIBUTES);
  }
  if (/(?:^|:)href$/.test(attrName) && !INSIDE.test(attrValue)) {
    attribute.keepAttr = false;
  }
});

/** The most shapes that all copies in a picture can hold together. */
const MOST_COPIED = 5_000;

/**
 * Copies of copies grow by themselves until they fill the memory: a few
 * lines can ask for millions of shapes. So a copy cannot hold another one,
 * and all of them together hold no more than can be drawn.
 */
function boundCopies(parts: DocumentFragment): void {
  // Of two parts with one name, a browser copies the first.
  const named = new Map(
    [...parts.querySelectorAll('[id]')].reverse().map((part) => [part.id, part]),
  );
  let copied = 0;
  for (const copy of parts.querySelectorAll('use')) {
    const name = copy.getAttribute('href') ?? copy.getAttribute('xlink:href') ?? '';
    const original = named.get(name.slice(1));
    if (original?.matches('use') === true || original?.querySelector('use')) {
      copy.remove();
    } else if (original !== undefined) {
      copied += 1 + original.querySelectorAll('*').length;
      if (copy.closest(FORMS) !== null) {
        original.setAttribute(COPIED_INTO_FORM, '');
      }
    }
  }
  if (copied > MOST_COPIED) {
    throw new Error(`its copies hold more than ${String(MOST_COPIED)} shapes`);
  }
}

export function clean(markup: string): DocumentFragment {
  const parts = purifier.sanitize(markup, {
    RETURN_DOM_FRAGMENT: true,
    // A style before everything else belongs to the picture too.
    FORCE_BODY: true,
    ADD_TAGS: ['use', 'animate', 'foreignObject'],
    ADD_ATTR: ['dominant-baseline', 'from', 'to'],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_TAGS: [
      'a',
      'area',
      'audio',
      'feImage',
      'form',
      'image',
      'img',
      'map',
      'picture',
      'source',
      'track',
      'video',
    ],
  });
  if (parts === null) {
    throw new Error('it cannot be read as SVG or HTML');
  }
  boundCopies(parts);
  return parts;
}
