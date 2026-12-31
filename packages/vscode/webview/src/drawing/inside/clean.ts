import createDOMPurify from 'dompurify';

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

/**
 * Copies of copies grow by themselves until they fill the memory: a few
 * lines can ask for millions of shapes. So a copy cannot hold another one.
 */
function dropNestedCopies(parts: DocumentFragment): void {
  for (const copy of parts.querySelectorAll('use')) {
    const name = copy.getAttribute('href') ?? copy.getAttribute('xlink:href') ?? '';
    const original = [...parts.querySelectorAll('[id]')].find(({ id }) => id === name.slice(1));
    if (original?.matches('use') === true || original?.querySelector('use')) {
      copy.remove();
    }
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
    throw new Error('It cannot be read as SVG or HTML.');
  }
  dropNestedCopies(parts);
  return parts;
}
