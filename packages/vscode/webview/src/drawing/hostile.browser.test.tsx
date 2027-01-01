import { expect, it } from 'vitest';
import '../styles.css';
import { currentLook } from './look';
import type { Drawn } from './messages';
import { drawPicture } from './workroom';

// A picture can hold what a file or a web page talked the model into. It must
// not change the rules it is drawn by, nor leave anything for the next one.

/** The first picture of a run waits for the library to be built and loaded. */
const FIRST_MS = 40_000;

async function draw(text: string): Promise<Drawn> {
  const result = await drawPicture('mermaid', text, 320, currentLook());
  if (!('drawn' in result)) {
    throw new Error(result.notDrawn.why);
  }
  return result.drawn;
}

it(
  'cannot loosen the rules of the library that draws it',
  async () => {
    const { markup } =
      await draw(`%%{init: {"securityLevel": "loose", "htmlLabels": true, "secure": []}}%%
flowchart LR
  A["<img src=x onerror=alert(1)>"] --> B
  click B href "https://example.invalid/b"`);
    const { body } = new DOMParser().parseFromString(markup, 'text/html');

    expect(body.querySelector('script, a, img, image')).toBeNull();
    expect(markup).not.toMatch(/\son\w+=|example\.invalid/);
  },
  FIRST_MS,
);

it(
  'leaves nothing behind for the next one',
  async () => {
    const plain = 'flowchart LR\n  Next --> One';
    const drawn = async (text: string): Promise<string> => {
      const { markup, css, width } = await draw(text);
      // Drawings are counted, so this is the one thing that differs.
      return `${String(width)} ${markup} ${css}`.replaceAll(/drawing-\d+/g, 'drawing');
    };
    const before = await drawn(plain);
    await draw(`%%{init: {"theme": "forest", "flowchart": {"nodeSpacing": 200}, "themeCSS": "* { fill: red }"}}%%
flowchart LR
  A --> B`);

    // With a remark in it, it is drawn again and not remembered.
    expect(await drawn(`${plain}\n%% again`)).toBe(before);
  },
  FIRST_MS,
);
