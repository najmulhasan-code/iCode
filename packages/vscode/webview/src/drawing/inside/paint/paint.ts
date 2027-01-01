import { baseStyles } from '../../frame';
import type { FileOrder } from '../../messages';
import { cannot } from './cannot';
import { asFile } from './file';
import { paintPage } from './page';
import { Painter } from './painter';
import { makePlain } from './plain';

/**
 * Makes a file of a picture that is drawn already.
 *
 * The page may load no image, also not one made of its own markup, so no
 * browser function turns a picture into pixels here. It is laid out once more
 * where it was drawn, and then painted on a canvas part by part, each at the
 * place where the browser has put it.
 */

/** The most pixels of an image: more would take hundreds of megabytes of memory. */
const MOST_PIXELS = 24_000_000;
/** An image is made at twice the size, so that its text stays sharp wherever it is shown. */
const LARGER = 2;

/** How much larger than the picture its image is. */
export function sizeOfImage(width: number, height: number): number {
  return Math.min(LARGER, Math.sqrt(MOST_PIXELS / (width * height)));
}

function lay({ drawn, look }: FileOrder): HTMLStyleElement {
  const sheet = document.createElement('style');
  sheet.textContent = `${baseStyles(look.font, look.ink, drawn.ground, look.dark)}\nhtml{overflow:hidden}\n${drawn.css}`;
  document.head.append(sheet);
  document.body.innerHTML = drawn.markup;
  return sheet;
}

async function paint({ drawn }: FileOrder): Promise<ArrayBuffer> {
  const { width, height, ground } = drawn;
  const scale = sizeOfImage(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const brush = canvas.getContext('2d');
  if (brush === null) {
    return cannot('too much in it');
  }
  brush.fillStyle = ground;
  brush.fillRect(0, 0, canvas.width, canvas.height);
  makePlain();
  const fit = new DOMMatrix([canvas.width / width, 0, 0, canvas.height / height, 0, 0]);
  paintPage(new Painter(brush, fit), document.body);
  const file = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/png');
  });
  return file === null ? cannot('too much in it') : file.arrayBuffer();
}

/** Makes the file that an order asks for: the bytes of a PNG, or the text of an SVG. */
export async function makeFile(order: FileOrder): Promise<ArrayBuffer | string> {
  const { width, height, ground } = order.drawn;
  const sheet = lay(order);
  try {
    return order.format === 'png' ? await paint(order) : asFile(width, height, ground);
  } finally {
    sheet.remove();
  }
}
