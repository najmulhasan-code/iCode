import { NO_NESTING, baseStyles } from '../frame';
import type { Drawn, Look } from '../messages';

/**
 * Paints a picture once before it is shown.
 *
 * A short text can ask for more painting than a computer can do: markers on
 * thousands of points, or filters over large areas. All that is painted with
 * it, the chat as well, would wait. Here only this frame does, and one that
 * takes too long is thrown away.
 */

/** The longest that painting may take, in milliseconds, and less when it is done again and again. */
const LONGEST = 300;
const LONGEST_MOVING = 100;
/** The most pixels that are painted on trial. A larger picture is painted smaller. */
const MOST_PIXELS = 16_000_000;

const MOVING = 'animate, animateMotion, animateTransform, set';
/** What appears only after a time is painted as well, and everything stands still. */
const ALL_IN_SIGHT = '*{animation:none!important;opacity:1!important;visibility:visible!important}';

/** What XML cannot hold, although a page can. */
// eslint-disable-next-line no-control-regex
const NOT_IN_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff\p{Surrogate}]/gu;

/** The picture as an image of its own. */
async function imageOf(body: HTMLElement, css: string, { width, height }: Drawn) {
  const style = document.createElement('style');
  style.textContent = css;
  body.prepend(style);
  const page = new XMLSerializer().serializeToString(body).replace(NOT_IN_XML, '');
  const size = `width="${String(width)}" height="${String(height)}"`;
  const image = new Image();
  const loaded = new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => {
      reject(new Error('it cannot be read as SVG or HTML'));
    };
  });
  image.src = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" ${size}><foreignObject ${size}>${page}</foreignObject></svg>`,
  )}`;
  await loaded;
  return image;
}

/** How long it takes to paint an image, in milliseconds. */
function paintingTime(image: HTMLImageElement, { width, height }: Drawn): number {
  const scale = Math.min(1, Math.sqrt(MOST_PIXELS / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  // A canvas that is read is painted in this process, and is done once it was read.
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const start = performance.now();
  context?.drawImage(image, 0, 0, canvas.width, canvas.height);
  context?.getImageData(0, 0, 1, 1);
  return performance.now() - start;
}

/** Throws when a picture takes too long to paint. */
export async function tryPainting(drawn: Drawn, { font, ink, dark }: Look): Promise<void> {
  const { body } = new DOMParser().parseFromString(drawn.markup, 'text/html');
  const parts = body.querySelectorAll(MOVING);
  const moves = parts.length > 0 || /keyframes/i.test(drawn.css);
  for (const part of parts) {
    part.remove();
  }
  const css = [NO_NESTING, baseStyles(font, ink, drawn.ground, dark), drawn.css];
  const image = await imageOf(body, [...css, moves ? ALL_IN_SIGHT : ''].join('\n'), drawn);
  const longest = moves ? LONGEST_MOVING : LONGEST;
  // A slow picture is painted twice: a computer that is busy for a moment slows one painting.
  if (paintingTime(image, drawn) > longest && paintingTime(image, drawn) > longest) {
    throw new Error(
      'it takes too long to paint: use fewer or smaller blurs, filters and masks, and fewer markers and copies',
    );
  }
}
