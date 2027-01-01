/**
 * Makes the parts of a picture stand alone: what a stylesheet or the browser
 * gives them is written into them, so that they look the same in a file.
 */

export type Styled = HTMLElement | SVGElement;

function isStyled(element: Element | undefined): element is Styled {
  return element instanceof HTMLElement || element instanceof SVGElement;
}

/** An address that leads out of the picture. Nothing behind one is shown on the page either. */
const OUTSIDE = /url\("(?!#)(?:[^"\\]|\\.)*"\)/g;

/** Writes every style that counts for an element into its copy. */
export function keepStyles(from: Element, to: Styled, pseudo?: string): void {
  const styles = getComputedStyle(from, pseudo);
  for (const name of styles) {
    to.style.setProperty(name, styles.getPropertyValue(name).replace(OUTSIDE, 'none'));
  }
}

/** Copies elements with the look they have where they stand now, whatever surrounds the copy. */
export function copyWithLook(from: Element): Styled {
  const copy = from.cloneNode(true) as Styled;
  const originals = [from, ...from.querySelectorAll('*')];
  [copy, ...copy.querySelectorAll('*')].forEach((one, at) => {
    const original = originals[at];
    if (original !== undefined && isStyled(one)) {
      keepStyles(original, one);
    }
  });
  return copy;
}

/** The transform that an element has beside those of what surrounds it. */
export function ownMatrix(element: SVGGraphicsElement): DOMMatrix {
  const outer = (element.parentElement as SVGGraphicsElement | null)?.getScreenCTM();
  const all = DOMMatrix.fromMatrix(element.getScreenCTM() ?? undefined);
  return outer === undefined || outer === null
    ? all
    : DOMMatrix.fromMatrix(outer.inverse()).multiply(all);
}

/** The words that a stylesheet puts before or after an element. */
function wordsOf(content: string, element: Element): string {
  const parts = content
    .replace(/ \/ .*$/, '')
    .match(/"(?:[^"\\]|\\.)*"|[\w-]+\((?:"[^"]*"|[^)"])*\)|\S+/g);
  return (parts ?? [])
    .map((part) => {
      const attribute = /^attr\(([\w-]+)\)$/.exec(part)?.[1];
      if (attribute !== undefined) {
        return element.getAttribute(attribute) ?? '';
      }
      if (part.startsWith('"')) {
        return part
          .slice(1, -1)
          .replace(/\\([\da-f]{1,6}) ?|\\(.)/gi, (_, code?: string, letter = '') =>
            code === undefined ? String(letter) : String.fromCodePoint(Number.parseInt(code, 16)),
          );
      }
      if (/^counters?\(/.test(part)) {
        throw new Error('it has numbers that a stylesheet counts, which no file can hold');
      }
      // A picture or a gradient: an empty part keeps its place and its look.
      return '';
    })
    .join('');
}

/** Makes what a stylesheet puts before or after an element an element of its own. */
export function writeOutContent(): void {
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
          if (part.textContent !== '') {
            // The words are in the element now. A backslash in them would pass for an address in hiding.
            part.style.removeProperty('content');
          }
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
