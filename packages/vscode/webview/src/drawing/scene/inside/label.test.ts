import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { type Object3D, PerspectiveCamera, Scene } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import type { Look } from '../../messages';
import { labelsFor } from './label';

setFlagsFromString('--expose-gc');
const clearMemory = runInNewContext('gc') as () => void;

const LOOK = { ink: 'rgb(0, 0, 0)', ground: 'rgb(255, 255, 255)', font: 'Arial', zoom: 1 } as Look;

// Reading a colour needs a real canvas.
vi.mock('../../inside/colour', () => ({ readColour: () => [0, 0, 0], contrast: () => 21 }));

afterEach(() => {
  vi.unstubAllGlobals();
});

it('a label that was replaced is let go, and the one in its place has its size', async () => {
  const brush = { measureText: () => ({ width: 40 }), strokeText: vi.fn(), fillText: vi.fn() };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => brush }) });
  const labels = labelsFor(LOOK);
  const [scene, camera] = [new Scene(), new PerspectiveCamera(40, 1, 0.1, 1_000)];
  const replaced = Array.from({ length: 20 }, (_, at): WeakRef<Object3D> => {
    const label = labels.make(at);
    scene.clear().add(label);
    labels.fit(scene, camera, 240);
    return new WeakRef(label);
  });
  scene.clear().add(labels.make('The last'));
  labels.fit(scene, camera, 240);

  // What was just looked at is held until this turn is over.
  await new Promise((resolve) => setTimeout(resolve));
  clearMemory();
  expect(replaced.filter((label) => label.deref() !== undefined)).toHaveLength(0);
  expect(labels.words(scene)).toEqual(['The last']);
  expect(scene.children[0]?.scale.y).toBeLessThan(1);
});
