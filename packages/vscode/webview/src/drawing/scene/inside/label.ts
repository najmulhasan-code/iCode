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
/** How much smaller all words get at a time when some cover each other. */
const STEP = 0.9;
/** With more labels than this, some always cover each other. */
const MOST_APART = 200;
/** The texture has more pixels than the screen, so that the letters stay sharp. */
const FINE = 2;

export interface Labels {
  readonly make: (words: string | number, wish?: { color?: string; size?: number }) => Sprite;
  /** Gives the labels in a scene their size for a view of this height in pixels. */
  readonly fit: (scene: Object3D, camera: Camera, height: number) => void;
  /** Makes the words smaller, as far as they can be read, when some cover others in this view. */
  readonly apart: (scene: Object3D, camera: Camera, width: number, height: number) => void;
  /** How much of the width and the height of the view a label takes. */
  readonly share: (label: Object3D) => readonly [number, number];
  readonly words: (scene: Object3D) => readonly string[];
}

interface Label {
  readonly words: string;
  readonly size: number;
  readonly across: number;
  readonly high: number;
}

export function labelsFor(look: Look): Labels {
  // A label that the code took out of its scene and forgot is not held here either.
  const all = new WeakMap<Object3D, Label>();
  const labelsIn = (scene: Object3D): readonly (readonly [Object3D, Label])[] => {
    const found: (readonly [Object3D, Label])[] = [];
    scene.traverse((object) => {
      const label = all.get(object);
      if (label !== undefined) {
        found.push([object, label]);
      }
    });
    return found;
  };
  /** What the sizes of all words are multiplied with, unless one would be too small by that. */
  let smaller = 1;
  const scaleOf = (size: number): number => Math.max(smaller, Math.min(1, LEAST / size));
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
      const shown = Math.max(LEAST, size) * look.zoom;
      const canvas = draw(text, color, shown);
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
      all.set(sprite, {
        words: text,
        size: shown,
        across: canvas.width / FINE,
        high: canvas.height / FINE,
      });
      return sprite;
    },
    fit(scene, camera, height) {
      const perPixel = 2 / (height * (camera.projectionMatrix.elements[5] ?? 1));
      const around = new Vector3();
      for (const [sprite, { size, across, high }] of labelsIn(scene)) {
        const parent: Object3D | null = sprite.parent;
        // What a label belongs to can be scaled. The words are not.
        const scale = (parent === null ? 1 : parent.getWorldScale(around).y) / scaleOf(size);
        sprite.scale.set((across * perPixel) / scale, (high * perPixel) / scale, 1);
      }
    },
    apart(scene, camera, width, height) {
      const shown = labelsIn(scene);
      if (shown.length > MOST_APART) {
        return;
      }
      camera.updateMatrixWorld();
      const places = shown.map(([sprite, { size, across, high }]) => {
        const { x, y } = sprite.getWorldPosition(new Vector3()).project(camera);
        const edge = size * EDGE * 2;
        return {
          x: (x * width) / 2,
          y: (y * height) / 2,
          size,
          across: across - edge,
          high: high - edge,
        };
      });
      const covered = (): number =>
        places.filter((one, at) =>
          places.slice(at + 1).some((other) => {
            const [a, b] = [scaleOf(one.size), scaleOf(other.size)];
            return (
              Math.abs(one.x - other.x) * 2 < one.across * a + other.across * b &&
              Math.abs(one.y - other.y) * 2 < one.high * a + other.high * b
            );
          }),
        ).length;
      let fewest = covered();
      let best = smaller;
      while (fewest > 0 && places.some(({ size }) => scaleOf(size) === smaller)) {
        smaller *= STEP;
        const now = covered();
        if (now < fewest) {
          fewest = now;
          best = smaller;
        }
      }
      smaller = best;
    },
    share(label) {
      const { across = 0, high = 0 } = all.get(label) ?? {};
      return [across / window.innerWidth, high / window.innerHeight];
    },
    words: (scene) => [...new Set(labelsIn(scene).map(([, { words }]) => words))],
  };
}
