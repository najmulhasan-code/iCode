import {
  type Camera,
  CanvasTexture,
  type Object3D,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Vector3,
} from 'three';
import { contrast, readColour } from '../../inside/colour';
import type { Look } from '../../messages';

/**
 * Words in a scene. A label always faces the viewer, lies over what is in
 * front of it, and has the same size on the screen from near and from far.
 */

/**
 * The usual size of the letters, and the smallest that can be read, in pixels.
 * Both grow with the text of the chat.
 */
const USUAL = 13;
const LEAST = 11;
/** The room for the edge around the letters, as a share of their size. */
const EDGE = 0.35;
/** Below this, letters and the edge around them run into each other. */
const LEAST_CONTRAST = 3;
/** The texture has more pixels than the screen, so that the letters stay sharp. */
const FINE = 2;

export interface Labels {
  readonly make: (words: string | number, wish?: { color?: string; size?: number }) => Sprite;
  /** Gives the labels their size for a view of this height in pixels. */
  readonly fit: (camera: Camera, height: number) => void;
  /** How much of the width and the height of the view a label takes. */
  readonly share: (label: Object3D) => readonly [number, number];
  readonly words: () => readonly string[];
}

export function labelsFor(look: Look): Labels {
  const all = new Map<
    Object3D,
    { readonly words: string; readonly across: number; readonly high: number }
  >();
  const draw = (words: string, colour: string, size: number) => {
    const canvas = document.createElement('canvas');
    const brush = canvas.getContext('2d');
    if (brush === null) {
      throw new Error('There is no canvas for a label.');
    }
    const lines = words.split('\n');
    const font = `600 ${String(size * FINE)}px ${look.font}`;
    const edge = size * EDGE * FINE;
    brush.font = font;
    canvas.width = Math.ceil(
      Math.max(...lines.map((line) => brush.measureText(line).width)) + edge * 2,
    );
    canvas.height = Math.ceil(lines.length * size * 1.25 * FINE + edge * 2);
    // A new size of the canvas takes the font away.
    brush.font = font;
    brush.textAlign = 'center';
    brush.textBaseline = 'middle';
    brush.lineJoin = 'round';
    brush.lineWidth = edge;
    const letters = readColour(colour);
    brush.strokeStyle =
      contrast(letters, readColour(look.ground)) < LEAST_CONTRAST ? look.ink : look.ground;
    brush.fillStyle = colour;
    lines.forEach((line, at) => {
      const y = edge + (at + 0.5) * size * 1.25 * FINE;
      brush.strokeText(line, canvas.width / 2, y);
      brush.fillText(line, canvas.width / 2, y);
    });
    return canvas;
  };
  return {
    make(words, { color = look.ink, size = USUAL } = {}) {
      const text = String(words);
      const canvas = draw(text, color, Math.max(LEAST, size) * look.zoom);
      const map = new CanvasTexture(canvas);
      map.colorSpace = SRGBColorSpace;
      const sprite = new Sprite(
        new SpriteMaterial({
          map,
          sizeAttenuation: false,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      sprite.renderOrder = 1_000;
      all.set(sprite, { words: text, across: canvas.width / FINE, high: canvas.height / FINE });
      return sprite;
    },
    fit(camera, height) {
      const perPixel = 2 / (height * (camera.projectionMatrix.elements[5] ?? 1));
      const around = new Vector3();
      for (const [sprite, { across, high }] of all) {
        const parent: Object3D | null = sprite.parent;
        // What a label belongs to can be scaled. The words are not.
        const scale = parent === null ? 1 : parent.getWorldScale(around).y;
        sprite.scale.set((across * perPixel) / scale, (high * perPixel) / scale, 1);
      }
    },
    share(label) {
      const { across = 0, high = 0 } = all.get(label) ?? {};
      return [across / window.innerWidth, high / window.innerHeight];
    },
    words: () => [...new Set([...all.values()].map(({ words }) => words))],
  };
}
