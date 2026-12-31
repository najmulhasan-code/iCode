/**
 * Styles in a frame whose policy ignores every style that is written into
 * markup. A style set through the object of an element counts, and so does a
 * stylesheet with the value of the frame. Both are used here in the place of
 * what a library or a model writes as text.
 */

const nonce = document.querySelector('script')?.nonce ?? '';

type Styled = HTMLElement | SVGElement;

/** Has the styles count that came with markup. */
function letStylesCount(root: ParentNode): void {
  for (const element of root.querySelectorAll<Styled>('[style]')) {
    element.style.cssText = element.getAttribute('style') ?? '';
  }
  for (const sheet of root.querySelectorAll('style')) {
    if (sheet.nonce !== nonce) {
      const own = document.createElement('style');
      own.textContent = sheet.textContent;
      sheet.replaceWith(own);
    }
  }
}

/** Puts a method in the place of one of the browser, which it is given to call. */
function replace<Method>(owner: object, name: string, by: (before: Method) => Method): void {
  const before = Object.getOwnPropertyDescriptor(owner, name);
  Object.defineProperty(owner, name, { ...before, value: by(before?.value as Method) });
}

/** Makes every way in which Mermaid writes a style into the page one that counts. */
export function styleThroughObjects(): void {
  type SetAttribute = (this: Element, name: string, value: string) => void;
  replace<SetAttribute>(
    Element.prototype,
    'setAttribute',
    (before) =>
      function (name, value) {
        if (name === 'style' && (this instanceof HTMLElement || this instanceof SVGElement)) {
          this.style.cssText = value;
        } else {
          before.call(this, name, value);
        }
      },
  );
  const markup = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  Object.defineProperty(Element.prototype, 'innerHTML', {
    ...markup,
    set(this: Element, value: string) {
      markup?.set?.call(this, value);
      letStylesCount(this);
    },
  });
  type Make = (this: Document, ...names: unknown[]) => Element;
  for (const name of ['createElement', 'createElementNS']) {
    replace<Make>(
      Document.prototype,
      name,
      (before) =>
        function (...names) {
          const made = before.apply(this, names);
          if (made.localName === 'style') {
            (made as HTMLStyleElement).nonce = nonce;
          }
          return made;
        },
    );
  }
}

/** Puts parts into the page, with their styles. */
export function show(parts: DocumentFragment): void {
  letStylesCount(parts);
  document.body.replaceChildren(parts);
}

/**
 * Takes all styles out of the page, as one stylesheet. A style of an element
 * becomes a rule for that element alone, which is stronger than any rule that
 * finds it by its id, as the style itself was.
 */
export function takeStyles(): string {
  const sheets = [...document.body.querySelectorAll('style')].map((sheet) => {
    sheet.remove();
    return sheet.textContent;
  });
  const own = [...document.body.querySelectorAll<Styled>('[style]')].map((element, at) => {
    const rule = `[data-own="${String(at)}"]:not(#_#_#_){${element.style.cssText}}`;
    element.removeAttribute('style');
    element.setAttribute('data-own', String(at));
    return rule;
  });
  return [...sheets, ...own].join('\n');
}
