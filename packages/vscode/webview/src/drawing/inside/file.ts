import { NO_NESTING, baseStyles } from '../frame';
import type { FileOrder } from '../messages';
import { widthIs } from './own';
import { asSvg } from './svgFile';

/**
 * Makes a file of a picture that is drawn already.
 *
 * It is laid out once more where it was drawn, and written as an SVG that
 * stands alone. A PNG is that SVG, painted by the browser: as an image it runs
 * no script and asks for nothing, and it is as sharp as the size it is painted
 * at. So both files are one picture.
 */

/** The most pixels of an image: more would take hundreds of megabytes of memory. */
const MOST_PIXELS = 24_000_000;
/** An image is made at twice the size, so that its text stays sharp wherever it is shown. */
const LARGER = 2;

const TOO_MUCH = 'it has too much in it for an image';

async function asPng(
  svg: string,
  { width, height, ground }: FileOrder['drawn'],
): Promise<ArrayBuffer> {
  const image = new Image();
  // Only from an address that holds the picture itself does a canvas give the pixels back.
  image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  await image.decode().catch(() => {
    throw new Error(TOO_MUCH);
  });
  const scale = Math.min(LARGER, Math.sqrt(MOST_PIXELS / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const brush = canvas.getContext('2d');
  if (brush === null) {
    throw new Error(TOO_MUCH);
  }
  brush.fillStyle = ground;
  brush.fillRect(0, 0, canvas.width, canvas.height);
  brush.drawImage(image, 0, 0, canvas.width, canvas.height);
  const file = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/png');
  });
  if (file === null) {
    throw new Error(TOO_MUCH);
  }
  return file.arrayBuffer();
}

/** Makes the file that an order asks for: the bytes of a PNG, or the text of an SVG. */
export async function makeFile({ format, drawn, look }: FileOrder): Promise<ArrayBuffer | string> {
  await widthIs(drawn.width);
  const sheet = document.createElement('style');
  sheet.textContent = `${NO_NESTING}${baseStyles(look.font, look.ink, drawn.ground, look.dark)}\nhtml{overflow:hidden}\n${drawn.css}`;
  document.head.append(sheet);
  let svg: string;
  try {
    document.body.innerHTML = drawn.markup;
    svg = asSvg(drawn.width, drawn.height, drawn.ground);
  } finally {
    sheet.remove();
  }
  return format === 'svg' ? svg : asPng(svg, drawn);
}
