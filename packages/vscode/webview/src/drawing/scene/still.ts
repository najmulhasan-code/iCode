import type { Still } from './messages';

/** Puts the picture of a scene that does not run on a canvas of its size. */
export function paintStill(
  still: Still,
  brush: Pick<CanvasRenderingContext2D, 'putImageData'> | null | undefined,
): void {
  const pixels = new Uint8ClampedArray(still.pixels);
  brush?.putImageData(new ImageData(pixels, still.width, still.height), 0, 0);
}

/** That picture as a PNG, on the ground of the chat. */
export async function pngOf(still: Still, ground: string): Promise<ArrayBuffer | undefined> {
  const scene = new OffscreenCanvas(still.width, still.height);
  paintStill(still, scene.getContext('2d'));
  const whole = new OffscreenCanvas(still.width, still.height);
  const brush = whole.getContext('2d');
  if (brush === null) {
    return undefined;
  }
  brush.fillStyle = ground;
  brush.fillRect(0, 0, still.width, still.height);
  brush.drawImage(scene, 0, 0);
  return (await whole.convertToBlob({ type: 'image/png' })).arrayBuffer();
}
