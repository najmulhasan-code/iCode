/** A colour as red, green and blue from 0 to 255, and how solid it is from 0 to 1. */
export interface Colour {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** `share` of the first colour over the second one. */
export function mix(over: Colour, under: Colour, share: number): Colour {
  const part = (a: number, b: number): number => Math.round(a * share + b * (1 - share));
  return { r: part(over.r, under.r), g: part(over.g, under.g), b: part(over.b, under.b), a: 1 };
}

export function asText({ r, g, b, a }: Colour): string {
  const parts = [r, g, b].map(String).join(', ');
  return a === 1 ? `rgb(${parts})` : `rgba(${parts}, ${String(a)})`;
}

/** As `#rrggbb`, which the libraries read everywhere. */
export function asHex({ r, g, b }: Colour): string {
  return `#${[r, g, b].map((part) => part.toString(16).padStart(2, '0')).join('')}`;
}

/** How light a colour is, as the WCAG defines relative luminance. */
function luminance({ r, g, b }: Colour): number {
  const [red = 0, green = 0, blue = 0] = [r, g, b].map((part) => {
    const share = part / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** The contrast of two solid colours, from 1 to 21, as the WCAG defines it. */
export function contrast(one: Colour, other: Colour): number {
  const [dark = 0, light = 0] = [luminance(one), luminance(other)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

let brush: CanvasRenderingContext2D | null | undefined;
const known = new Map<string, Colour>();

/** Reads a colour in any way CSS writes one. */
export function readColour(text: string): Colour {
  const before = known.get(text);
  if (before !== undefined) {
    return before;
  }
  brush ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (brush === null) {
    throw new Error('Colours cannot be read here.');
  }
  brush.clearRect(0, 0, 1, 1);
  brush.fillStyle = '#000';
  brush.fillStyle = text;
  brush.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = brush.getImageData(0, 0, 1, 1).data;
  const colour = { r, g, b, a: a / 255 };
  known.set(text, colour);
  return colour;
}
