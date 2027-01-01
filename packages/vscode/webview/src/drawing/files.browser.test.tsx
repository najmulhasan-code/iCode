import { describe, expect, it } from 'vitest';
import { cdp } from 'vitest/browser';
import { isPlainSvg } from '../../../src/drawing/pictureFile';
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
        const apart = [0, 1, 2].map((part) =>
          Math.abs((data[place + part] ?? 0) - (data[part] ?? 0)),
        );
        count += Math.max(...apart) > 60 ? 1 : 0;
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
    const words =
      '<p onclick="f()" style="background:url(https://a.example/b.png)">a &lt; b</p>' +
      '<table background="https://a.example/c.png"><tr><td background="https://a.example/d.png">1</td></tr></table>';
    for (const text of [DRAWING, PAGE + words]) {
      const { file } = await seen(text, 'svg');
      expect(typeof file === 'string' && isPlainSvg(file)).toBe(true);
      expect(file).not.toMatch(/class=|data-own|a\.example/);
    }
  });

  it('as svg is taken also when a stylesheet puts words with a backslash before a part', async () => {
    const text = `<style>p::before{content:"C:\\\\src\\a ";white-space:pre}</style><p>Words</p>`;
    const { file } = await seen(text, 'svg');
    expect(file).toContain('C:\\src\n');
    expect(typeof file === 'string' && isPlainSvg(file)).toBe(true);
  });

  it('as png has what only a browser can paint', async () => {
    const text = `<div style="height:100px;background:rgb(200, 0, 0);
      mask-image:linear-gradient(90deg, #000 50%, transparent 50%)"></div>`;
    const { at } = await seen(text, 'png');
    expect(at(0.2, 0.5)).toEqual([200, 0, 0, 255]);
    expect(at(0.8, 0.5)).toEqual(GROUND);
  });

  it('keeps colours that mix with what is below them', async () => {
    const text = `<svg viewBox="0 0 200 100"><style>.m { mix-blend-mode: multiply }</style>
      <rect width="200" height="100" fill="rgb(255, 255, 0)"/>
      <rect class="m" width="200" height="100" fill="rgb(0, 255, 255)"/></svg>`;
    for (const format of ['png', 'svg'] as const) {
      const { at } = await seen(text, format);
      expect(at(0.5, 0.5)).toEqual([0, 255, 0, 255]);
    }
  });

  it('leaves a button to the browser, which draws it only while it has no border written', async () => {
    const { file } = await seen('<p style="color:rgb(200, 0, 0)"><button>Go</button></p>', 'svg');
    const button = /<button[^>]*>/.exec(typeof file === 'string' ? file : '')?.[0];
    expect(button).toContain('font');
    expect(button).not.toMatch(/border-(color|style|width|block|inline|top)|background-color/);
  });

  it('has no image in it that the page does not show either', async () => {
    const red = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="red"/></svg>')}`;
    const text = `<div style='height:100px;background:url("${red}")'><img src='${red}'></div>`;
    for (const format of ['png', 'svg'] as const) {
      const { file, at } = await seen(text, format);
      expect(at(0.5, 0.5)).toEqual(GROUND);
      expect(typeof file === 'string' ? file : '').not.toContain('data:');
    }
  });

  it('is not made when it could not be like the picture, and says why', async () => {
    const text = '<style>p{counter-increment:n}p::before{content:counter(n)}</style><p>Words</p>';
    expect(await made(text, 'png')).toEqual({
      notMade: 'it has numbers that a stylesheet counts, which no file can hold',
    });
  });
});

/** What is used here of the connection to the browser below the page. */
interface BrowserSession {
  send(command: 'Network.enable' | 'Network.disable'): Promise<unknown>;
  on(
    event: 'Network.requestWillBeSent',
    listen: (told: { request: { url: string } }) => void,
  ): unknown;
}

describe('an SVG as an image, which is what the policy of the page lets in', () => {
  it('runs no script and asks for nothing outside', async () => {
    const asked: string[] = [];
    const session = cdp() as unknown as BrowserSession;
    await session.send('Network.enable');
    session.on('Network.requestWillBeSent', ({ request }) => asked.push(request.url));
    const at = 'https://outside.invalid/';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" onload="change()">
<style>@import "${at}style.css"; rect { stroke: url(${at}a.svg#b) }</style>
<rect id="r" width="20" height="20" fill="rgb(0, 200, 0)"/><image href="${at}image.png" width="9" height="9"/>
<foreignObject width="9" height="9"><iframe xmlns="http://www.w3.org/1999/xhtml" src="${at}frame"/></foreignObject>
<script>change(); function change() { document.getElementById('r').setAttribute('fill', 'red'); fetch('${at}script') }</script></svg>`;
    const image = new Image();
    image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    await image.decode();
    // Shows that a request would be seen here.
    await fetch(`${at}seen`).catch(() => undefined);
    await expect.poll(() => asked.filter((url) => url.startsWith(at))).toEqual([`${at}seen`]);
    // Else the browser goes on telling of every request, also once all tests have ended.
    await session.send('Network.disable');
    const brush = document.createElement('canvas').getContext('2d');
    brush?.drawImage(image, 0, 0);
    expect([...(brush?.getImageData(15, 15, 1, 1).data ?? [])]).toEqual([0, 200, 0, 255]);
  });
});
