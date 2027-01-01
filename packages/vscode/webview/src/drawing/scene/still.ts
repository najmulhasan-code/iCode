import type { Still } from './messages';

/** Puts the picture of a scene that does not run on a canvas of its size. */
export function paintStill(
  still: Still,
  brush: Pick<CanvasRenderingContext2D, 'putImageData'> | null | undefined,
): void {
  if (still.pixels.byteLength === 0) {
    return;
  }
  const pixels = new Uint8ClampedArray(still.pixels);
  brush?.putImageData(new ImageData(pixels, still.width, still.height), 0, 0);
}

/** That picture on a canvas that is not on the page. */
export function canvasOf(still: Still): OffscreenCanvas {
  const canvas = new OffscreenCanvas(still.width, still.height);
  paintStill(still, canvas.getContext('2d'));
  return canvas;
}

/** A painted picture as a PNG, on the ground of the chat. */
export async function pngOf(
  picture: HTMLCanvasElement | OffscreenCanvas,
  ground: string,
): Promise<ArrayBuffer | undefined> {
  const { width, height } = picture;
  const whole = new OffscreenCanvas(width, height);
  const brush = whole.getContext('2d');
  if (brush === null) {
    return undefined;
  }
  brush.fillStyle = ground;
  brush.fillRect(0, 0, width, height);
  brush.drawImage(picture, 0, 0);
  return (await whole.convertToBlob({ type: 'image/png' })).arrayBuffer();
}
