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

purifier.addHook('uponSanitizeAttribute', (_element, attribute) => {
  if (/(?:^|:)href$/.test(attribute.attrName) && !INSIDE.test(attribute.attrValue)) {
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
