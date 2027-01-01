import { readColour } from '../colour';
import { onlyShadow, shadowsOf } from './box';
import { cannot } from './cannot';

/** Gives a canvas the font of an element. */
export function useFont(brush: CanvasRenderingContext2D, styles: CSSStyleDeclaration): void {
  brush.font = `${styles.fontStyle} ${styles.fontWeight} ${styles.fontSize} ${styles.fontFamily}`;
  brush.letterSpacing = styles.letterSpacing === 'normal' ? '0px' : styles.letterSpacing;
  brush.fontKerning = styles.fontKerning as CanvasFontKerning;
  brush.fontVariantCaps = styles.fontVariantCaps as CanvasFontVariantCaps;
  brush.textBaseline = 'alphabetic';
  brush.textAlign = 'left';
  brush.direction = 'ltr';
}

/** The text as it is shown, with the capitals that its style asks for. */
export function inCapitals(text: string, styles: CSSStyleDeclaration, before = ' '): string {
  switch (styles.textTransform) {
    case 'uppercase':
      return text.toUpperCase();
    case 'lowercase':
      return text.toLowerCase();
    case 'capitalize':
      return /[\p{L}\p{N}]$/u.test(before)
        ? text
        : text.replace(/^\P{L}*\p{L}/u, (start) => start.toUpperCase());
    default:
      return text;
  }
}

interface Piece {
  readonly text: string;
  readonly x: number;
  readonly y: number;
}

const letters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Where each word of a text stands. A browser has laid it out already, so a
 * word is painted at its own place, and the ends of lines need no thought.
 */
function piecesOf(text: Text, styles: CSSStyleDeclaration, ascent: number): Piece[] {
  const range = document.createRange();
  const { data } = text;
  // A canvas knows nothing of figures of one width, and such like: each letter then has its place.
  const special = styles.fontVariantNumeric !== 'normal' || styles.fontFeatureSettings !== 'normal';
  const place = (from: number, to: number, shown: string): Piece | undefined => {
    range.setStart(text, from);
    range.setEnd(text, to);
    const [box] = range.getClientRects();
    return box === undefined || box.height === 0
      ? undefined
      : { text: shown, x: box.left, y: box.top + ascent };
  };
  return [...data.matchAll(/\S+/g)].flatMap(({ 0: word, index }) => {
    const shown = inCapitals(word, styles, data[index - 1]);
    range.setStart(text, index);
    range.setEnd(text, index + word.length);
    const lines = new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size;
    if (lines <= 1 && !special) {
      return place(index, index + word.length, shown) ?? [];
    }
    return [...letters.segment(word)].flatMap(
      ({ segment, index: at }) =>
        place(
          index + at,
          index + at + segment.length,
          inCapitals(segment, styles, at === 0 ? data[index - 1] : 'a'),
        ) ?? [],
    );
  });
}

/** The lines through or under a text, each from the element that asks for it. */
function decorationsOf(element: Element | null): CSSStyleDeclaration[] {
  const found: CSSStyleDeclaration[] = [];
  for (let one = element; one !== null; one = one.parentElement) {
    const styles = getComputedStyle(one);
    if (styles.textDecorationLine !== 'none') {
      found.push(styles);
    }
    if (styles.display.startsWith('inline-') || styles.position === 'absolute') {
      break;
    }
  }
  return found;
}

function paintDecorations(
  brush: CanvasRenderingContext2D,
  text: Text,
  size: number,
  ascent: number,
): void {
  const ways = decorationsOf(text.parentElement);
  if (ways.length === 0) {
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(text);
  for (const { left, top, width } of range.getClientRects()) {
    for (const styles of ways) {
      const own = Number.parseFloat(styles.textDecorationThickness);
      const thick = Number.isNaN(own) ? Math.max(1, size / 14) : own;
      const away = Number.parseFloat(styles.textUnderlineOffset);
      brush.fillStyle = styles.textDecorationColor;
      const places = {
        underline: top + ascent + (Number.isNaN(away) ? Math.max(1, size * 0.1) : away),
        'line-through': top + ascent - size * 0.3,
        overline: top,
      };
      for (const [name, y] of Object.entries(places)) {
        if (styles.textDecorationLine.includes(name)) {
          brush.fillRect(left, y, width, thick);
        }
      }
    }
  }
}

/** Paints a text of a page of HTML. `ink` stands for its own colour, where only its form counts. */
export function paintText(brush: CanvasRenderingContext2D, text: Text, ink?: string): void {
  const element = text.parentElement;
  if (element === null || text.data.trim() === '') {
    return;
  }
  const styles = getComputedStyle(element);
  if (styles.visibility !== 'visible') {
    return;
  }
  if (styles.writingMode !== 'horizontal-tb') {
    cannot('text that runs down');
  }
  brush.save();
  useFont(brush, styles);
  const ascent = brush.measureText('x').fontBoundingBoxAscent;
  const pieces = piecesOf(text, styles, ascent);
  const size = Number.parseFloat(styles.fontSize);
  const fill = (): void => {
    for (const piece of pieces) {
      brush.fillText(piece.text, piece.x, piece.y);
    }
  };
  if (ink === undefined) {
    brush.fillStyle = '#000';
    for (const shadow of shadowsOf(styles.textShadow).reverse()) {
      onlyShadow(brush, shadow, fill);
    }
  }
  const colour = ink ?? styles.webkitTextFillColor;
  if (readColour(colour).a > 0) {
    brush.fillStyle = colour;
    fill();
  }
  const line = Number.parseFloat(styles.webkitTextStrokeWidth);
  if (line > 0) {
    brush.lineWidth = line;
    brush.strokeStyle = ink ?? styles.webkitTextStrokeColor;
    for (const piece of pieces) {
      brush.strokeText(piece.text, piece.x, piece.y);
    }
  }
  if (ink === undefined) {
    paintDecorations(brush, text, size, ascent);
  }
  brush.restore();
}

/** Paints the mark or the number of a list, which a browser puts before the first line. */
export function paintMarker(brush: CanvasRenderingContext2D, item: Element): void {
  const styles = getComputedStyle(item);
  const marker = getComputedStyle(item, '::marker');
  const { listStyleType: type } = styles;
  if (type === 'none' || styles.visibility !== 'visible' || marker.content === 'none') {
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(item);
  const [line] = range.getClientRects();
  const box = item.getBoundingClientRect();
  const inside = styles.listStylePosition === 'inside';
  if (line === undefined) {
    return;
  }
  brush.save();
  useFont(brush, marker);
  const { fontBoundingBoxAscent: ascent } = brush.measureText('x');
  const left =
    box.left + Number.parseFloat(styles.borderLeftWidth) + Number.parseFloat(styles.paddingLeft);
  const base = line.top + ascent;
  brush.fillStyle = marker.color;
  brush.strokeStyle = marker.color;
  const quoted = /^"(.*)"$/.exec(type)?.[1];
  if (inside) {
    cannot('a list with its marks inside');
  }
  if (type === 'disc' || type === 'circle' || type === 'square') {
    const reach = (ascent * 2) / 3;
    const wide = Math.floor((reach + 1) / 2);
    const x = left - Math.floor(reach) - 8;
    const y = base - ascent + Math.floor((3 * (ascent - reach)) / 2);
    brush.beginPath();
    if (type === 'square') {
      brush.rect(x, y, wide, wide);
    } else {
      brush.arc(
        x + wide / 2,
        y + wide / 2,
        wide / 2 - (type === 'circle' ? 0.5 : 0),
        0,
        2 * Math.PI,
      );
    }
    if (type === 'circle') {
      brush.lineWidth = 1;
      brush.stroke();
    } else {
      brush.fill();
    }
  } else {
    const items = [...(item.parentElement?.children ?? [])].filter((one) => one.localName === 'li');
    const start = Number(item.parentElement?.getAttribute('start') ?? 1);
    const number = start + items.indexOf(item);
    const letter = String.fromCharCode(97 + ((number - 1) % 26));
    const words =
      quoted ??
      (type === 'decimal'
        ? `${String(number)}. `
        : type === 'decimal-leading-zero'
          ? `${String(number).padStart(2, '0')}. `
          : /^lower-(alpha|latin)$/.test(type)
            ? `${letter}. `
            : /^upper-(alpha|latin)$/.test(type)
              ? `${letter.toUpperCase()}. `
              : cannot(`a list of the kind ${type}`));
    brush.fillText(words, left - brush.measureText(words).width, base);
  }
  brush.restore();
}
