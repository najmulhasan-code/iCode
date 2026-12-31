import mermaid from 'mermaid';
import type { Drawn, Order } from '../messages';
import { baseStyles } from '../frame';
import { clean } from './clean';
import { turned } from './direction';
import { type OwnLook, mermaidConfig, themeGround } from './mermaidLook';
import { finishSvg } from './size';
import { show } from './styles';

/** Whether the text sets this in its own configuration, at the top or in a directive. */
function sets(text: string, name: string): string | undefined {
  const own = [/^\s*---\n[\s\S]*?\n---/, /%%\{[\s\S]*?\}%%/g].flatMap(
    (part) => text.match(part) ?? [],
  );
  return new RegExp(`\\b${name}\\b["']?\\s*:\\s*["']?([\\w-]*)`).exec(own.join('\n'))?.[1];
}

/** The least room between two labels under an axis, in pixels. */
const APART = 6;

/**
 * Leaves out what would lie over the labels of a schedule: a date that begins
 * before the one next to it ends, and the line of today when that is before
 * the first day.
 */
function tidySchedule(drawing: SVGSVGElement): void {
  const labels = [...drawing.querySelectorAll('.grid .tick text')];
  const first = drawing.querySelector('.grid .tick line')?.getBoundingClientRect();
  const today = drawing.querySelector('.today line');
  if (first !== undefined && today !== null && today.getBoundingClientRect().left < first.left) {
    today.remove();
  }
  let end = Number.NEGATIVE_INFINITY;
  for (const label of labels) {
    const { left, right } = label.getBoundingClientRect();
    if (left < end + APART) {
      label.remove();
    } else {
      end = right;
    }
  }
}

let count = 0;

/** How a drawing is made different from the usual, so that it fits better. */
type Fit = Partial<Pick<OwnLook, 'larger' | 'apart'>>;

async function drawOnce(order: Order, text: string, fit: Fit = {}): Promise<Drawn> {
  const theme = sets(text, 'theme');
  const colours = sets(text, 'themeVariables') !== undefined;
  mermaid.initialize(
    mermaidConfig(order, {
      theme,
      colours,
      elk: /\belk\b/.test(text),
      larger: 1,
      apart: 0,
      ...fit,
    }),
  );
  // Mermaid works the other colours of a theme out of the ones a text sets
  // only when that text names the theme as well.
  const whole = colours && theme === undefined ? `${text}\n%%{init: {"theme": "base"}}%%` : text;
  count += 1;
  const { svg } = await mermaid.render(`drawing-${String(count)}`, whole);
  show(clean(svg));
  const drawing = document.body.querySelector('svg');
  if (drawing === null) {
    throw new Error('Nothing was drawn.');
  }
  tidySchedule(drawing);
  return finishSvg(drawing, order, true, themeGround(theme) ?? order.look.ground);
}

/** The narrowest that a picture can be shown and still be read. */
function leastWidth({ width, leastScale }: Drawn): number {
  return width * leastScale;
}

/** How much larger the text of a drawing gets at most, so that the drawing can shrink. */
const LARGEST = 2.4;

/** How far apart the sides of a talk have to stand to use the width there is. */
function roomBetween({ markup, width }: Drawn, room: number): number {
  const sides = markup.match(/class="[^"]*\bactor-top\b/g)?.length ?? 0;
  return sides < 2 ? 0 : Math.floor((room - width) / (sides - 1));
}

/**
 * Draws text in the language of Mermaid. One that is too wide to be read is
 * drawn again in its other direction, and then with larger text: many kinds
 * have parts of a fixed size, which leave room for that. The narrowest is
 * kept. A talk between a few sides gets the whole width instead.
 */
export async function drawMermaid(order: Order): Promise<Drawn> {
  const { look, text, width } = order;
  const base = document.createElement('style');
  base.textContent = baseStyles(look.font, look.ink, look.ground, look.dark);
  document.head.append(base);
  try {
    let best = { drawn: await drawOnce(order, text), text };
    const apart = Math.min(roomBetween(best.drawn, width), 120);
    if (apart > 8) {
      return await drawOnce(order, text, { apart });
    }
    const tryAs = async (other: string, fit?: Fit): Promise<void> => {
      // One that fails takes nothing away: there is a drawing already.
      const drawn = await drawOnce(order, other, fit).catch(() => undefined);
      if (drawn !== undefined && leastWidth(drawn) < leastWidth(best.drawn)) {
        best = { drawn, text: other };
      }
    };
    const other = turned(text);
    if (leastWidth(best.drawn) > width && other !== undefined) {
      await tryAs(other);
    }
    const short = leastWidth(best.drawn) / width;
    if (short > 1) {
      await tryAs(best.text, { larger: Math.min(short * 1.05, LARGEST) });
    }
    return best.drawn;
  } finally {
    base.remove();
  }
}
