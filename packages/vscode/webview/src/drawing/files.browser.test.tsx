import { describe, expect, it } from 'vitest';
import { isPlainSvg } from '../../../src/pictureFile';
import '../styles.css';
import { currentLook } from './look';
import type { MadeFile, PictureFormat } from './messages';
import { drawPicture, fileOf } from './workroom';

// The real frame draws these pictures and makes files of them; the files are then looked at as images.

const WAIT = 40_000;
const GROUND = [10, 20, 30, 255];

async function made(text: string, format: PictureFormat): Promise<MadeFile> {
  const look = { ...currentLook(), ground: 'rgb(10, 20, 30)' };
  const result = await drawPicture('picture', text, 200, look);
  if (!('drawn' in result)) {
    throw new Error(result.notDrawn.why);
  }
  return fileOf({ format, drawn: result.drawn, look });
}

/** The file as an image, and the colour it has at a point given as shares of its sides. */
async function seen(text: string, format: PictureFormat) {
  const file = await made(text, format);
  if (!('file' in file)) {
    throw new Error(file.notMade);
  }
  const image = new Image();
  // An SVG with a page inside can be read back from a canvas only when it came as a data address.
  image.src =
    typeof file.file === 'string'
      ? `data:image/svg+xml,${encodeURIComponent(file.file)}`
      : URL.createObjectURL(new Blob([file.file], { type: 'image/png' }));
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const brush = canvas.getContext('2d', { willReadFrequently: true });
  brush?.drawImage(image, 0, 0);
  return {
    file: file.file,
    size: [image.naturalWidth, image.naturalHeight],
    at: (x: number, y: number) => [
      ...(brush?.getImageData(x * canvas.width, y * canvas.height, 1, 1).data ?? []),
    ],
    /** How many points of a part differ from the colour at its corner. */
    marks: (x: number, y: number, width: number, height: number) => {
      const { data } = brush?.getImageData(
        x * canvas.width,
        y * canvas.height,
        width * canvas.width,
        height * canvas.height,
      ) ?? { data: [] };
      let count = 0;
      for (let place = 0; place < data.length; place += 4) {
        count += Math.abs((data[place] ?? 0) - (data[0] ?? 0)) > 60 ? 1 : 0;
      }
      return count;
    },
  };
}

const DRAWING = `<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
<style>.a { fill: rgb(200, 0, 0) }</style>
<defs><marker id="m" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="10" markerHeight="10"><rect width="10" height="10" fill="rgb(0, 0, 200)"/></marker>
<g id="shape"><rect width="20" height="20" fill="rgb(0, 200, 0)"/></g></defs>
<rect class="a" x="10" y="10" width="40" height="40"/><use href="#shape" x="70" y="20"/>
<path d="M120 30H170" stroke="rgb(200, 200, 0)" stroke-width="2" marker-end="url(#m)"/>
<text x="20" y="85" font-size="20">Words</text></svg>`;

const PAGE = `<style>.k::after{content:"";position:absolute;right:0;top:0;width:20px;height:20px;background:rgb(0, 0, 200)}</style>
<div class="k" style="position:relative;height:60px;background:rgb(200, 0, 0);color:rgb(0, 0, 0)">Words</div>
<div style="height:40px;width:40px;margin-left:80px;background:rgb(0, 200, 0);transform:translateX(40px)"></div>`;

describe('the file of a picture', () => {
  it.each(['png', 'svg'] as const)(
    'as %s has every part of a drawing in its place, on the ground of the chat',
    async (format) => {
      const { size, at, marks } = await seen(DRAWING, format);
      expect(size).toEqual(format === 'png' ? [400, 200] : [200, 100]);
      expect(at(0.01, 0.02)).toEqual(GROUND);
      expect(at(0.15, 0.3)).toEqual([200, 0, 0, 255]);
      expect(at(0.4, 0.3)).toEqual([0, 200, 0, 255]);
      expect(at(0.85, 0.27)).toEqual([0, 0, 200, 255]);
      expect(at(0.7, 0.3)).toEqual([200, 200, 0, 255]);
      expect(marks(0.09, 0.65, 0.3, 0.25)).toBeGreaterThan(50);
    },
    WAIT,
  );

  it.each(['png', 'svg'] as const)(
    'as %s has every part of a page in its place',
    async (format) => {
      const { at, marks } = await seen(PAGE, format);
      expect(at(0.02, 0.9)).toEqual(GROUND);
      expect(at(0.5, 0.3)).toEqual([200, 0, 0, 255]);
      expect(at(0.98, 0.05)).toEqual([0, 0, 200, 255]);
      expect(at(0.7, 0.8)).toEqual([0, 200, 0, 255]);
      expect(marks(0, 0.02, 0.25, 0.2)).toBeGreaterThan(50);
    },
  );

  it('as svg stands alone, and is one that the extension takes', async () => {
    const words = '<p onclick="f()" style="background:url(https://a.example/b.png)">a &lt; b</p>';
    for (const text of [DRAWING, PAGE + words]) {
      const { file } = await seen(text, 'svg');
      expect(typeof file === 'string' && isPlainSvg(file)).toBe(true);
      expect(file).not.toMatch(/class=|data-own|a\.example/);
    }
  });

  it('is not made when it could not be like the picture, and says why', async () => {
    const text = '<div style="mask-image:linear-gradient(#000, transparent)">Words</div>';
    expect(await made(text, 'png')).toEqual({
      notMade: 'it has a mask, which cannot be put into an image',
    });
  });
});
