// Text that can be read in every theme. A theme picks its own colours, and
// some of its greys are too faint for small text, above all light on dark.
// Each colour of the theme is measured on the grounds the page puts it on. One
// that is too faint is moved towards white or black until it can be read, and
// one that is clear enough is left as the theme has it.

/** Red, green and blue from 0 to 255, and how much of it covers what is under it. */
export type Colour = readonly [red: number, green: number, blue: number, alpha: number];

/**
 * How much text stands out, as WCAG 2.2 counts it. 7 is its stricter step for
 * text (1.4.6), and holds for all that is read. 4.5 is its lowest (1.4.3), and
 * holds for the hint in an empty field, which would be taken for typed text if
 * it were clearer, and for a ground that is there only under the pointer.
 */
const CLEAR = 7;
const ENOUGH = 4.5;

/** What text stands on, and how clear it has to be there. */
export interface Ground {
  readonly colour: Colour;
  readonly least: number;
  /** How much of the text's own colour is mixed into the ground. */
  readonly tint?: number;
}

const WHITE: Colour = [255, 255, 255, 1];
const BLACK: Colour = [0, 0, 0, 1];

/** One colour laid over another that covers everything. */
export function over([r, g, b, alpha]: Colour, under: Colour, share = 1): Colour {
  const part = alpha * share;
  const mix = (top: number, low: number): number => top * part + low * (1 - part);
  return [mix(r, under[0]), mix(g, under[1]), mix(b, under[2]), 1];
}

function luminance([r, g, b]: Colour): number {
  const linear = (part: number): number =>
    part <= 0.04045 * 255 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The contrast of two colours that cover everything, from 1 to 21. */
export function contrast(one: Colour, other: Colour): number {
  const [a, b] = [luminance(one), luminance(other)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/**
 * How clear a text is on the ground where it falls short the most, as a part
 * of what is needed there: at 1 and above it can be read everywhere.
 */
export function clearness(text: Colour, grounds: readonly Ground[]): number {
  return Math.min(
    ...grounds.map(({ colour, least, tint = 0 }) => {
      const ground = over(text, colour, tint);
      return contrast(over(text, ground), ground) / least;
    }),
  );
}

/**
 * The colour itself when it can be read on all its grounds. Otherwise the
 * nearest one that can, on the way to white or to black, whichever is clearer
 * there. Where no colour is clear enough, it is white or black.
 */
export function readable(text: Colour, grounds: readonly Ground[]): Colour {
  const first = grounds[0];
  if (first === undefined || clearness(text, grounds) >= 1) {
    return text;
  }
  const from = over(text, first.colour);
  const end = clearness(WHITE, grounds) >= clearness(BLACK, grounds) ? WHITE : BLACK;
  // In whole numbers, as it is written: a part left out could be too much.
  const towards = (share: number): Colour => {
    const [r, g, b] = over(end, from, share);
    return [Math.round(r), Math.round(g), Math.round(b), 1];
  };
  let [near, far] = [0, 1];
  for (let turn = 0; turn < 10; turn += 1) {
    const middle = (near + far) / 2;
    if (clearness(towards(middle), grounds) >= 1) {
      far = middle;
    } else {
      near = middle;
    }
  }
  return towards(far);
}

/** The colours of a theme by their names, each absent when the theme has none. */
type Theme = (name: string) => Colour | undefined;

/**
 * The colours of the theme that change, by their names. `page` is the colour
 * behind everything, and covers it all.
 */
export function readableColours(theme: Theme, page: Colour): ReadonlyMap<string, Colour> {
  const on = (name: string, under: Colour): Colour => {
    const colour = theme(name);
    return colour === undefined ? under : over(colour, under);
  };
  const input = on('input-background', page);
  // The sheet above the message box, which has the ground of the box where a theme names none.
  const sheet = on('editorWidget-background', theme('editorWidget-background') ? page : input);
  const clear = (colour: Colour, tint?: number): Ground => ({
    colour,
    least: CLEAR,
    ...(tint === undefined ? {} : { tint }),
  });
  const enough = (colour: Colour, tint?: number): Ground => ({
    ...clear(colour, tint),
    least: ENOUGH,
  });
  const plain = [
    clear(page),
    clear(sheet),
    ...[page, sheet].flatMap((ground) => [
      enough(on('list-hoverBackground', ground)),
      enough(on('toolbar-hoverBackground', ground)),
    ]),
  ];
  // With the fills that the styles make from the colour of the text: a control
  // in the message box, the same one pressed, and the level that is chosen.
  const filled = [...plain, clear(input, 0.09), enough(input, 0.13), clear(sheet, 0.12)];
  const texts: readonly (readonly [name: string, grounds: readonly Ground[]])[] = [
    ['foreground', filled],
    ['editorWidget-foreground', filled],
    ['descriptionForeground', plain],
    ['errorForeground', plain],
    ['textLink-foreground', plain],
    ['textLink-activeForeground', plain],
    ['icon-foreground', [enough(page), enough(sheet)]],
    ['input-foreground', [clear(input)]],
    ['input-placeholderForeground', [enough(input)]],
    ['editorHoverWidget-foreground', [clear(on('editorHoverWidget-background', page))]],
  ];
  const changed = new Map<string, Colour>();
  const change = (name: string, grounds: readonly Ground[]): void => {
    const colour = theme(name);
    if (colour !== undefined) {
      const now = readable(colour, grounds);
      if (now.some((part, at) => part !== colour[at])) {
        changed.set(name, now);
      }
    }
  };
  // A fill changes where the words on it do not. It can let the page or the
  // sheet through, and is what is seen there.
  const giveWay = (name: string, words: Colour | undefined, least: number): void => {
    const fill = theme(name);
    if (fill === undefined || words === undefined) {
      return;
    }
    const seen = over(fill, page);
    if ([seen, over(fill, sheet)].some((one) => contrast(over(words, one), one) < least)) {
      changed.set(name, readable(seen, [{ colour: over(words, seen), least }]));
    }
  };
  for (const [name, grounds] of texts) {
    change(name, grounds);
  }
  // The words of the chosen line. Where they are white or black already and
  // that is not enough, the ground of the line gives way.
  const name = theme('list-activeSelectionForeground')
    ? 'list-activeSelectionForeground'
    : 'foreground';
  const line = 'list-activeSelectionBackground';
  if (name !== 'foreground' && theme(line) !== undefined) {
    change(name, [clear(on(line, page)), clear(on(line, sheet))]);
  }
  giveWay(line, changed.get(name) ?? theme(name), CLEAR);
  // A button keeps the colour of its words, most often white.
  giveWay('button-background', theme('button-foreground'), ENOUGH);
  giveWay('button-hoverBackground', theme('button-foreground'), ENOUGH);
  return changed;
}

/** Reads any colour that a style can hold. */
function reader(): (written: string) => Colour | undefined {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const pen = canvas.getContext('2d', { willReadFrequently: true });
  return (written) => {
    if (pen === null || !CSS.supports('color', written)) {
      return undefined;
    }
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = written;
    pen.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, alpha = 0] = pen.getImageData(0, 0, 1, 1).data;
    return [r, g, b, alpha / 255];
  };
}

/**
 * Keeps the colours of the page readable, now and after each change of the
 * theme. VS Code writes the colours of the theme on the root of the page. The
 * ones that change are written on the body under the same names, so every
 * style that uses a colour of the theme gets one that can be read.
 */
export function keepReadable(): () => void {
  const read = reader();
  const { body, documentElement: root } = document;
  let written: readonly string[] = [];
  const update = (): void => {
    const styles = getComputedStyle(root);
    const page = read(getComputedStyle(body).backgroundColor);
    const changed = readableColours(
      (name) => read(styles.getPropertyValue(`--vscode-${name}`).trim()),
      page === undefined ? WHITE : over(page, WHITE),
    );
    for (const name of written) {
      body.style.removeProperty(name);
    }
    written = [...changed].map(([name, [r, g, b]]) => {
      body.style.setProperty(`--vscode-${name}`, `rgb(${[r, g, b].join(' ')})`);
      return `--vscode-${name}`;
    });
  };
  update();
  const watcher = new MutationObserver(update);
  watcher.observe(root, { attributes: true, attributeFilter: ['style'] });
  watcher.observe(body, { attributes: true, attributeFilter: ['class'] });
  return () => {
    watcher.disconnect();
  };
}
