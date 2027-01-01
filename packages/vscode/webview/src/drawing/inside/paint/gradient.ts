import { type Colour, asText, readColour } from '../colour';
import { cannot } from './cannot';

/** Splits text at a mark that is outside of every bracket and quote. */
export function splitOutside(text: string, mark: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let part = '';
  for (const letter of text) {
    if (letter === '"') {
      quoted = !quoted;
    } else if (!quoted && letter === '(') {
      depth += 1;
    } else if (!quoted && letter === ')') {
      depth -= 1;
    }
    if (depth === 0 && !quoted && mark.test(letter)) {
      parts.push(part);
      part = '';
    } else {
      part += letter;
    }
  }
  return [...parts, part].map((one) => one.trim()).filter((one) => one !== '');
}

/** A length that a browser has worked out: pixels, or a share of a side. */
export function lengthOf(text: string, side: number): number {
  const sum = /^calc\((.*)\)$/.exec(text)?.[1];
  if (sum !== undefined) {
    // What is left of a sum is a share and pixels.
    const [first = '0px', sign = '+', second = '0px'] = sum.split(/\s+([+-])\s+/);
    return lengthOf(first, side) + (sign === '-' ? -1 : 1) * lengthOf(second, side);
  }
  const value = Number.parseFloat(text);
  if (Number.isNaN(value)) {
    return cannot(`a length such as ${text.slice(0, 40)}`);
  }
  return text.endsWith('%') ? (value * side) / 100 : value;
}

interface Stop {
  readonly at: number;
  readonly colour: Colour;
}

/** Reads the stops of a gradient, each as a share of its line. */
function stopsOf(parts: readonly string[], read: (length: string) => number): Stop[] {
  const found = parts.flatMap((part): { at?: number; colour: Colour }[] => {
    const [first = '', ...places] = splitOutside(part, /\s/);
    if (!/^[a-z#]/i.test(first) || first.startsWith('calc')) {
      return cannot('a gradient with a hint');
    }
    const colour = readColour(first);
    return places.length === 0
      ? [{ colour }]
      : places.map((place) => ({ colour, at: read(place) }));
  });
  // The first and the last stand at the ends, and none before the one it follows.
  const known: (number | undefined)[] = found.map(({ at }) => at);
  known[0] ??= 0;
  known[known.length - 1] ??= 1;
  let furthest = Number.NEGATIVE_INFINITY;
  known.forEach((at, index) => {
    if (at !== undefined) {
      furthest = Math.max(furthest, at);
      known[index] = furthest;
    }
  });
  return found.map(({ colour }, index) => {
    const own = known[index];
    if (own !== undefined) {
      return { colour, at: own };
    }
    const before = known.findLastIndex((at, place) => at !== undefined && place < index);
    const after = known.findIndex((at, place) => at !== undefined && place > index);
    const [from = 0, to = 1] = [known[before], known[after]];
    return { colour, at: from + ((to - from) * (index - before)) / (after - before) };
  });
}

function between(one: Stop, other: Stop, share: number): Stop {
  const a = one.colour.a + (other.colour.a - one.colour.a) * share;
  // Each colour counts as much as it is solid, as CSS has it.
  const part = (name: 'r' | 'g' | 'b'): number =>
    a === 0
      ? one.colour[name]
      : (one.colour[name] * one.colour.a * (1 - share) +
          other.colour[name] * other.colour.a * share) /
        a;
  return {
    at: one.at + (other.at - one.at) * share,
    colour: { r: part('r'), g: part('g'), b: part('b'), a },
  };
}

/** How many steps stand for a change from solid to clear, which a canvas mixes in another way. */
const STEPS = 16;
/** The most times that a gradient is repeated. */
const MOST_REPEATS = 500;

function colourAt(stops: readonly Stop[], at: number): Colour {
  const after = stops.findIndex((stop) => stop.at >= at);
  const [one, other] = [stops[after - 1], stops[after]];
  if (one === undefined || other === undefined) {
    return (other ?? stops.at(-1) ?? { colour: { r: 0, g: 0, b: 0, a: 0 } }).colour;
  }
  const length = other.at - one.at;
  return length === 0 ? other.colour : between(one, other, (at - one.at) / length).colour;
}

/** Writes the stops into a gradient of the canvas, which knows only shares from 0 to 1. */
function writeStops(gradient: CanvasGradient, stops: readonly Stop[], repeats: boolean): void {
  let all = [...stops];
  const [first, last] = [stops[0], stops.at(-1)];
  if (first === undefined || last === undefined) {
    return;
  }
  const length = last.at - first.at;
  if (repeats && length > 0) {
    if (1 / length > MOST_REPEATS) {
      cannot('a very fine gradient');
    }
    all = [];
    for (let turn = Math.floor(-last.at / length); turn * length + first.at < 1; turn += 1) {
      all.push(...stops.map((stop) => ({ ...stop, at: stop.at + turn * length })));
    }
  }
  const fine = all.flatMap((stop, index) => {
    const next = all[index + 1];
    return next === undefined || next.colour.a === stop.colour.a || next.at === stop.at
      ? [stop]
      : Array.from({ length: STEPS }, (_, step) => between(stop, next, step / STEPS));
  });
  const inside = fine.filter(({ at }) => at > 0 && at < 1);
  gradient.addColorStop(0, asText(colourAt(fine, 0)));
  for (const { at, colour } of inside) {
    gradient.addColorStop(at, asText(colour));
  }
  gradient.addColorStop(1, asText(colourAt(fine, 1)));
}

const SIDES: Record<string, number> = { top: 0, right: 90, bottom: 180, left: 270 };

/** The direction of a gradient, in radians from the top. */
function directionOf(text: string, width: number, height: number): number {
  if (text.endsWith('deg')) {
    return (Number.parseFloat(text) * Math.PI) / 180;
  }
  const names = text.replace(/^to /, '').split(' ');
  const [one = 'bottom', other] = names;
  if (other === undefined) {
    return ((SIDES[one] ?? 180) * Math.PI) / 180;
  }
  // To a corner: the line stands so that the two corners beside it have one colour.
  const across = names.includes('right') ? 1 : -1;
  const down = names.includes('bottom') ? 1 : -1;
  return Math.atan2(across * height, -down * width);
}

function placeOf(text: string, width: number, height: number): [number, number] {
  const [across = '50%', down = '50%'] = splitOutside(text, /\s/);
  const words: Record<string, string> = {
    left: '0%',
    top: '0%',
    center: '50%',
    right: '100%',
    bottom: '100%',
  };
  return [lengthOf(words[across] ?? across, width), lengthOf(words[down] ?? down, height)];
}

/** The two radii of a round gradient. */
function radiiOf(
  shape: string,
  x: number,
  y: number,
  width: number,
  height: number,
): [number, number] {
  const sides = { x: [x, width - x].map(Math.abs), y: [y, height - y].map(Math.abs) };
  const near = [Math.min(...sides.x), Math.min(...sides.y)] as const;
  const far = [Math.max(...sides.x), Math.max(...sides.y)] as const;
  const circle = /\bcircle\b/.test(shape);
  const lengths = splitOutside(shape.replace(/\b(circle|ellipse)\b/, ''), /\s/).filter(
    (part) => /^[\d.c]/.test(part) && !part.startsWith('closest'),
  );
  const [first, second] = lengths;
  if (first !== undefined) {
    const across = lengthOf(first, width);
    return [across, second === undefined ? across : lengthOf(second, height)];
  }
  const closest = shape.includes('closest');
  if (shape.includes('side')) {
    const [a, b] = closest ? near : far;
    const one = closest ? Math.min(a, b) : Math.max(a, b);
    return circle ? [one, one] : [a, b];
  }
  const [a, b] = closest ? near : far;
  return circle ? [Math.hypot(a, b), Math.hypot(a, b)] : [a * Math.SQRT2, b * Math.SQRT2];
}

/** Paints a gradient of CSS over a box that begins at 0, 0. */
export function paintGradient(
  brush: CanvasRenderingContext2D,
  text: string,
  width: number,
  height: number,
): void {
  const [, repeating, kind, inside = ''] =
    /^(repeating-)?(linear|radial|conic)-gradient\((.*)\)$/s.exec(text) ??
    cannot('an image from elsewhere');
  const parts = splitOutside(inside, /,/);
  const [head = ''] = parts;
  if (/(^|\s)in\s/.test(head)) {
    cannot('a gradient in another colour space');
  }
  const led = /^(-?[\d.]+(deg|%|px)|to |from |at |circle|ellipse|closest|farthest|calc)/.test(head);
  const stops = led ? parts.slice(1) : parts;
  const first = led ? head : '';
  const repeats = repeating !== undefined;
  brush.save();
  if (kind === 'linear') {
    const angle = directionOf(first === '' ? '180deg' : first, width, height);
    const length = Math.abs(width * Math.sin(angle)) + Math.abs(height * Math.cos(angle));
    const [x, y] = [(Math.sin(angle) * length) / 2, (-Math.cos(angle) * length) / 2];
    const line = brush.createLinearGradient(
      width / 2 - x,
      height / 2 - y,
      width / 2 + x,
      height / 2 + y,
    );
    writeStops(
      line,
      stopsOf(stops, (at) => lengthOf(at, length) / length),
      repeats,
    );
    brush.fillStyle = line;
    brush.fillRect(0, 0, width, height);
  } else if (kind === 'radial') {
    const [shape = '', place = '50% 50%'] = first.startsWith('at ')
      ? ['', first.slice(3)]
      : first.split(' at ');
    const [x, y] = placeOf(place, width, height);
    const [across, down] = radiiOf(shape, x, y, width, height).map((radius) =>
      Math.max(radius, 0.01),
    );
    if (across === undefined || down === undefined) {
      return;
    }
    const round = brush.createRadialGradient(0, 0, 0, 0, 0, across);
    writeStops(
      round,
      stopsOf(stops, (at) => lengthOf(at, across) / across),
      repeats,
    );
    brush.beginPath();
    brush.rect(0, 0, width, height);
    brush.translate(x, y);
    brush.scale(1, down / across);
    brush.fillStyle = round;
    brush.fill();
  } else {
    const from = /from (-?[\d.]+)deg/.exec(first)?.[1] ?? '0';
    const [x, y] = placeOf(/at (.*)$/.exec(first)?.[1] ?? '50% 50%', width, height);
    const turn = brush.createConicGradient(((Number(from) - 90) * Math.PI) / 180, x, y);
    const share = (at: string): number =>
      at.endsWith('deg') ? Number.parseFloat(at) / 360 : lengthOf(at, 1);
    writeStops(turn, stopsOf(stops, share), repeats);
    brush.fillStyle = turn;
    brush.fillRect(0, 0, width, height);
  }
  brush.restore();
}
