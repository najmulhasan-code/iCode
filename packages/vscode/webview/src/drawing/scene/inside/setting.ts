import {
  type Camera,
  DirectionalLight,
  HemisphereLight,
  NeutralToneMapping,
  type Object3D,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Look } from '../../messages';
import { LARGEST_SIDE, type Still, type View } from '../messages';
import type { Clock } from './clock';
import { type Content, contentOf, fitCamera, isFlat, isPerspective } from './fit';
import { noteClicks } from './keys';
import { labelsFor } from './label';
import { library } from './library';

/**
 * The setting that the code of a scene starts in: a scene, a camera, a
 * renderer that fills the frame, and controls that turn the camera by hand.
 *
 * Code that makes these itself, as it would for a page of its own, works too:
 * a renderer that it makes is the one that is here, its own scene and camera
 * are taken over once it draws them, and its controls take the place of these.
 */

/** More pixels than this for each pixel of the page cost much and show little. */
const FINEST = 2;
/** The same for the picture that is left of a scene, and for one that is kept as a file. */
const FINEST_STILL = 1.5;
const SAVED = 2;

export interface Setting {
  /** What the code finds by name. */
  readonly names: Readonly<Record<string, unknown>>;
  readonly canvas: HTMLCanvasElement;
  /** Called once the code has run: whether it listens for clicks. */
  readonly hearsClicks: () => boolean;
  readonly controls: () => OrbitControls;
  /** The words of all labels. */
  readonly words: () => readonly string[];
  readonly turn: (seconds: number, resting: boolean) => boolean;
  /** Draws, unless the code has just done so itself. */
  readonly draw: () => void;
  /** Runs something once the frame has a size. That can come after the code has run. */
  readonly onceSized: (run: () => void) => void;
  /** Lights the scene and finds the view. Says whether there is anything to see. */
  readonly settle: (view: View | undefined) => boolean;
  readonly picture: () => Still;
  /** The scene as it is now, as a PNG on the ground of the chat. */
  readonly save: () => Promise<ArrayBuffer>;
}

export function makeSetting(
  look: Look,
  clock: () => Clock,
  shaderFailed: (text: string) => void,
): Setting {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  const canvas = renderer.domElement;
  const render = renderer.render.bind(renderer);
  const setSize = renderer.setSize.bind(renderer);
  const setPixelRatio = renderer.setPixelRatio.bind(renderer);
  const scene = new Scene();
  const camera = new PerspectiveCamera(40, 1, 0.1, 1_000);
  const labels = labelsFor(look);
  let controls = takeControls(new OrbitControls(camera, canvas));
  /** What is seen on the screen: what the code drew last, or what it was given. */
  let seen: { readonly scene: Object3D; readonly camera: Camera } = { scene, camera };
  /** What the code drew last for effects that follow. */
  let aside: typeof seen | undefined;
  /** The effects that the code draws the scene with. */
  let effects: EffectComposer | undefined;
  let drewItself = false;
  /** Whether what is drawn now is not the scene, but what shiny things mirror. */
  let drawsMirrored = false;
  /** What waits for the frame to have a size. */
  const waiting: (() => void)[] = [];

  function takeControls(made: OrbitControls): OrbitControls {
    made.addEventListener('change', () => {
      clock().drawSoon();
    });
    made.mouseButtons.RIGHT = null;
    // A finger that moves up or down still scrolls the chat.
    canvas.style.touchAction = 'pan-y';
    return made;
  }

  renderer.toneMapping = NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.debug.onShaderError = (gl, _program, vertex, fragment) => {
    const logs = [fragment, vertex].map((shader) => gl.getShaderInfoLog(shader) ?? '');
    shaderFailed(logs.join('').split('\n')[0] ?? '');
  };
  // The size belongs to the frame, whatever size the code asks for.
  renderer.setSize = () => undefined;
  renderer.setPixelRatio = () => undefined;
  renderer.render = (what, from) => {
    if (drawsMirrored) {
      render(what, from);
      return;
    }
    if (what.isScene === true) {
      if (renderer.getRenderTarget() === null) {
        seen = { scene: what, camera: from };
        shape(from);
      } else {
        aside = { scene: what, camera: from };
      }
      labels.fit(what, from, window.innerHeight);
    } else if (aside !== undefined && renderer.getRenderTarget() === null) {
      // The last of the effects fills the screen with what was drawn before.
      seen = aside;
    }
    drewItself = true;
    render(what, from);
  };

  function shape(what: Camera): void {
    const aspect = window.innerWidth / Math.max(1, window.innerHeight);
    if (isPerspective(what)) {
      if (what.aspect !== aspect) {
        what.aspect = aspect;
        what.updateProjectionMatrix();
      }
    } else if (isFlat(what)) {
      const middle = (what.left + what.right) / 2;
      const half = ((what.top - what.bottom) / 2) * aspect;
      what.left = middle - half;
      what.right = middle + half;
      what.updateProjectionMatrix();
    }
  }

  function takeSize(fine = Math.min(window.devicePixelRatio, FINEST)): void {
    // First, as each of these can take the size itself.
    for (const run of hasSize() ? waiting.splice(0) : []) {
      run();
    }
    setPixelRatio(fine);
    setSize(window.innerWidth, window.innerHeight);
    shape(seen.camera);
    effects?.setPixelRatio(fine);
    effects?.setSize(window.innerWidth, window.innerHeight);
  }

  function hasSize(): boolean {
    return window.innerWidth > 0 && window.innerHeight > 0;
  }

  function onceSized(run: () => void): void {
    if (hasSize()) {
      run();
    } else {
      waiting.push(run);
    }
  }

  /** Finds the view of the scene, which depends on the size of the frame. */
  function place(view: View | undefined, content: Content | undefined): void {
    if (content === undefined) {
      return;
    }
    shape(seen.camera);
    controls.object = seen.camera;
    fitCamera(seen.camera, controls, content);
    controls.saveState();
    if (view !== undefined) {
      seen.camera.position.fromArray(view);
      controls.target.fromArray(view, 3);
      seen.camera.zoom = view[6] ?? 1;
      seen.camera.updateProjectionMatrix();
      controls.update();
    }
    labels.apart(seen.scene, seen.camera, window.innerWidth, window.innerHeight);
  }

  function drawNow(): void {
    if (effects === undefined) {
      renderer.render(seen.scene, seen.camera);
    } else {
      effects.render();
    }
    drewItself = false;
  }

  /** Draws at another size and copies it, before the browser shows anything of it. */
  function copyAt(fine: number, ground?: string): CanvasRenderingContext2D {
    const copy = document.createElement('canvas');
    const brush = copy.getContext('2d');
    if (brush === null) {
      throw new Error('There is no canvas for the picture.');
    }
    takeSize(fine);
    drawNow();
    copy.width = canvas.width;
    copy.height = canvas.height;
    if (ground !== undefined) {
      brush.fillStyle = ground;
      brush.fillRect(0, 0, copy.width, copy.height);
    }
    brush.drawImage(canvas, 0, 0);
    takeSize();
    drawNow();
    return brush;
  }

  /** Adds the lights that the code left out. */
  function light(lit: Object3D, reach: number, centre: Vector3): void {
    const lights: Object3D[] = [];
    lit.traverse((object) => {
      if (object.isLight === true) {
        lights.push(object);
      }
    });
    const fromAllSides = (one: Object3D): boolean =>
      one.isAmbientLight === true || one.isHemisphereLight === true;
    const strong = lights.some((one) => !fromAllSides(one));
    if (!lights.some(fromAllSides)) {
      lit.add(new HemisphereLight(0xffffff, 0x8a8f99, strong ? 0.6 : 1.5));
    }
    if (!strong) {
      const sun = new DirectionalLight(0xffffff, 1.6);
      sun.position.copy(centre).add(new Vector3(0.7, 1.4, 1).multiplyScalar(reach * 2));
      sun.target.position.copy(centre);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2_048, 2_048);
      sun.shadow.normalBias = reach * 0.004;
      sun.shadow.radius = 4;
      const { camera: width } = sun.shadow;
      width.left = width.bottom = -reach * 1.5;
      width.right = width.top = reach * 1.5;
      width.near = reach * 0.1;
      width.far = reach * 8;
      lit.add(sun, sun.target);
    }
    // What is shiny needs something around it to mirror.
    if (lit instanceof Scene && lit.environment === null) {
      drawsMirrored = true;
      const maker = new PMREMGenerator(renderer);
      lit.environment = maker.fromScene(new RoomEnvironment(), 0.04).texture;
      lit.environmentIntensity = 0.4;
      maker.dispose();
      drawsMirrored = false;
    }
  }

  takeSize();
  document.body.append(canvas);
  window.addEventListener('resize', () => {
    takeSize();
    drawNow();
  });
  const clicks = noteClicks(canvas);

  return {
    names: {
      THREE: {
        ...library,
        WebGLRenderer: function () {
          return renderer;
        },
        OrbitControls: function (own: Camera) {
          controls.dispose();
          controls = clicks.without(() => takeControls(new OrbitControls(own, canvas)));
          return controls;
        },
        EffectComposer: function (own: WebGLRenderer, target?: unknown) {
          effects = new EffectComposer(own, target);
          return effects;
        },
      },
      scene,
      camera,
      renderer,
      controls,
      label: labels.make,
      theme: look,
    },
    canvas,
    hearsClicks: clicks.end,
    controls: () => controls,
    words: () => labels.words(seen.scene),
    turn(seconds, resting) {
      const { autoRotate } = controls;
      if (!autoRotate && !controls.enableDamping) {
        return false;
      }
      controls.autoRotate = autoRotate && !resting;
      controls.update(seconds);
      controls.autoRotate = autoRotate;
      return autoRotate && !resting;
    },
    draw() {
      if (!drewItself) {
        drawNow();
      }
      drewItself = false;
    },
    onceSized,
    settle(view) {
      // Only here is it seen, wherever the code has put it.
      document.body.append(canvas);
      const content = contentOf(seen.scene, labels.share);
      if (content === undefined) {
        return false;
      }
      const centre = content.box.getCenter(new Vector3());
      const reach = Math.max(content.box.getSize(new Vector3()).length() / 2, 1e-3);
      light(seen.scene, reach, centre);
      if (hasSize()) {
        place(view, content);
      } else {
        // By then, the code can have moved the camera or what it looks at.
        waiting.push(() => {
          place(view, contentOf(seen.scene, labels.share));
        });
      }
      // What the code drew before had another view and other lights.
      drewItself = false;
      return true;
    },
    picture() {
      const brush = copyAt(Math.min(window.devicePixelRatio, FINEST_STILL));
      const { width, height } = brush.canvas;
      const { position, zoom } = seen.camera;
      return {
        width,
        height,
        pixels: brush.getImageData(0, 0, width, height).data.buffer,
        view: [...position.toArray(), ...controls.target.toArray(), zoom],
      };
    },
    save() {
      const side = Math.max(window.innerWidth, window.innerHeight);
      const { canvas: copy } = copyAt(Math.min(SAVED, LARGEST_SIDE / side), look.ground);
      return new Promise((resolve, reject) => {
        copy.toBlob((png) => {
          if (png === null) {
            reject(new Error('The picture could not be made.'));
          } else {
            resolve(png.arrayBuffer());
          }
        });
      });
    },
  };
}
