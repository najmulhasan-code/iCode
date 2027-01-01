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

/** What can make a part many times slower to paint than its shape alone. */
const COSTLY = [
  'filter',
  'backdrop-filter',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
] as const;

/** Forms that are painted again and again, so nothing inside one moves. */
const REPEATED = 'filter, marker, pattern';
const MARKERS = COSTLY.filter((name) => name.startsWith('marker'));

/**
 * Takes out each animation written as an element that could make a picture
 * many times slower than it was on trial: one inside a repeated form, and one
 * that gives a line with markers more points, each of which gets a marker.
 */
function stopCostlyMoves(): void {
  for (const move of document.body.querySelectorAll('animate, animateMotion, animateTransform')) {
    const name = move.getAttribute('href') ?? move.getAttribute('xlink:href');
    const target = name === null ? move.parentElement : document.getElementById(name.slice(1));
    const repeated = [move, target].some((part) => part?.closest(REPEATED));
    const points = /^(?:d|points)$/.test(move.getAttribute('attributeName') ?? '');
    const marked = (part: Element): boolean =>
      MARKERS.some(
        (marker) => !/^(?:none)?$/.test(getComputedStyle(part).getPropertyValue(marker)),
      );
    if (repeated || (points && target !== null && marked(target))) {
      move.remove();
    }
  }
}

/** The most shapes that all markers in a picture can add together. */
const MOST_MARKED = 20_000;

/**
 * Each point of a line can get a marker, and each marker can hold many shapes.
 * What is out of sight takes no time on trial and can come into sight later,
 * so these are counted, wherever they are.
 */
function boundMarkers(): void {
  const all = [...document.body.querySelectorAll('*')];
  const partsOf = (copy: Element): Element[] => {
    const name = copy.getAttribute('href') ?? copy.getAttribute('xlink:href') ?? '';
    const original = document.getElementById(name.slice(1));
    return original === null ? [] : [original, ...original.querySelectorAll('*')];
  };
  const sizes = [...document.body.querySelectorAll('marker')].map((marker) =>
    [...marker.querySelectorAll('*')].reduce(
      (size, part) => size + (part.matches('use') ? partsOf(part).length : 1),
      1,
    ),
  );
  const markers = new Map(
    all.map((part) => {
      const styles = getComputedStyle(part);
      const [start = 0, mid = 0, end = 0] = MARKERS.map((name) =>
        /^(?:none)?$/.test(styles.getPropertyValue(name)) ? 0 : 1,
      );
      // Every point has a letter or a number of its own.
      const line = styles.getPropertyValue('d') + (part.getAttribute('points') ?? '');
      const points = mid === 0 ? 0 : (line.match(/[a-z]|\d+\.?\d*|\.\d+/gi)?.length ?? 0);
      return [part, start + points + end];
    }),
  );
  const shown = all.flatMap((part) => (part.matches('use') ? [part, ...partsOf(part)] : [part]));
  const count = shown.reduce((sum, part) => sum + (markers.get(part) ?? 0), 0);
  if (count * Math.max(0, ...sizes) > MOST_MARKED) {
    throw new Error('its markers hold too many shapes: use fewer points or simpler markers');
  }
}

/**
 * Rules that keep what is costly as it is now, without any animation. What is
 * painted on trial is then what is shown: an animation can move and colour a
 * part, but it cannot bring a filter that was not there. They stand in a layer
 * before all styles of the picture, so none of those is stronger.
 */
function keepCostly(): string {
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important}';
  document.head.append(still);
  stopCostlyMoves();
  boundMarkers();
  // Without such an element, a clip is a simple shape, and can change.
  const names = document.querySelector('clipPath') === null ? COSTLY : [...COSTLY, 'clip-path'];
  const rule = (value: (name: string) => string): string =>
    `{${names.map((name) => `${name}:${value(name)}!important`).join(';')}}`;
  const rules = [...document.body.querySelectorAll('*')].flatMap((element, at) => {
    const styles = getComputedStyle(element);
    const value = (name: string): string => styles.getPropertyValue(name) || 'none';
    if (names.every((name) => value(name) === 'none')) {
      return [];
    }
    element.setAttribute('data-costly', String(at));
    const own = `[data-costly="${String(at)}"]`;
    // Each point of a line with markers gets one, so the line keeps its points.
    const line = MARKERS.some((name) => value(name) !== 'none') ? styles.getPropertyValue('d') : '';
    return [`${own}${rule(value)}`, ...(line === '' ? [] : [`${own}{d:${line}!important}`])];
  });
  still.remove();
  return `@layer{:is(${REPEATED}) *{animation:none!important}:not([data-costly])${rule(() => 'none')}${rules.join('')}}`;
}

/**
 * Takes all styles out of the page, as one stylesheet. A style of an element
 * becomes a rule for that element alone, which is stronger than any rule that
 * finds it by its id, as the style itself was.
 */
export function takeStyles(): string {
  const kept = keepCostly();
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
  return [kept, ...sheets, ...own].join('\n');
}
