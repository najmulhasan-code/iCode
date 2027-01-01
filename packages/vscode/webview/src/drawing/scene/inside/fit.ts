import { Box3, type Camera, type Object3D, type OrthographicCamera, Vector3 } from 'three';
import type { PerspectiveCamera } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/**
 * Puts the camera where the whole scene is seen. A model writes a scene
 * without seeing it, so a camera that it left alone is placed here, and one
 * that it placed moves back when a part of the scene would be cut off.
 */

/** From where a scene is looked at, when its code does not say. */
const FROM = [1, 0.75, 1.6] as const;
/** The same for a scene that is as flat as a sheet facing the viewer. */
const FROM_FRONT = [0.25, 0.15, 1] as const;
/** The room around a scene, as a share of its size. */
const ROOM = 1.12;
/** Further back than this, a near view is meant to be one. */
const MOST_BACK = 2.5;
/** How much larger than all the rest a floor is, and a sky around the scene. */
const FLOOR = 2.5;
const SKY = 6;
/** How many points of the shapes are looked at, all together. */
const MOST_POINTS = 20_000;

/** The things of a scene, leaving out a wide floor and a sky around them. */
export interface Content {
  readonly box: Box3;
  /** Points on their outside, as many as are needed to tell how far they reach. */
  readonly points: readonly Point[];
}

interface Point {
  readonly at: Vector3;
  /** The share of the view that the words of a label at this point take. */
  readonly wide: number;
  readonly tall: number;
}

/** Words that take more of the view than this are cut off, so that the scene stays large. */
const MOST_WORDS = 0.6;

interface Part {
  readonly object: Object3D;
  readonly box: Box3;
  readonly reach: number;
  readonly flat: boolean;
}

function reachOf(box: Box3): number {
  return box.getSize(new Vector3()).length() / 2;
}

function isLabel(object: Object3D): boolean {
  return object.isSprite === true && object.material?.sizeAttenuation === false;
}

/** The box around one object, without its children. */
function boxOf(object: Object3D): Box3 | undefined {
  const { geometry } = object;
  if (geometry === undefined) {
    return undefined;
  }
  // The words of a label have their size on the screen. In the scene they are a point.
  if (isLabel(object)) {
    const at = object.getWorldPosition(new Vector3());
    return new Box3(at, at.clone());
  }
  // Copies of one shape count together, wherever they are.
  const shaped = object.isInstancedMesh === true ? object : geometry;
  shaped.computeBoundingBox?.();
  return shaped.boundingBox?.clone().applyMatrix4(object.matrixWorld);
}

function partsOf(scene: Object3D): Part[] {
  const parts: Part[] = [];
  scene.updateWorldMatrix(false, true);
  scene.traverseVisible((object) => {
    const box = boxOf(object);
    if (box !== undefined && !box.isEmpty()) {
      const { x, y, z } = box.getSize(new Vector3());
      const reach = reachOf(box);
      parts.push({ object, box, reach, flat: Math.min(x, y, z) < reach * 0.02 });
    }
  });
  return parts.sort((a, b) => a.reach - b.reach);
}

function cornersOf({ min, max }: Box3): Vector3[] {
  return [min.x, max.x].flatMap((x) =>
    [min.y, max.y].flatMap((y) => [min.z, max.z].map((z) => new Vector3(x, y, z))),
  );
}

function pointsOf({ object, box }: Part, most: number): Vector3[] {
  const shape = object.geometry?.attributes?.position;
  if (shape === undefined || object.isInstancedMesh === true || object.isSprite === true) {
    return cornersOf(box);
  }
  const step = Math.max(1, Math.ceil(shape.count / most));
  const points: Vector3[] = [];
  for (let at = 0; at < shape.count; at += step) {
    points.push(new Vector3().fromBufferAttribute(shape, at).applyMatrix4(object.matrixWorld));
  }
  return points;
}

/**
 * @param share How much of the width and the height of the view a label takes.
 */
export function contentOf(
  scene: Object3D,
  share: (label: Object3D) => readonly [number, number],
): Content | undefined {
  const parts = partsOf(scene);
  const upTo: Box3[] = [];
  for (const { box } of parts) {
    upTo.push((upTo.at(-1)?.clone() ?? new Box3()).union(box));
  }
  let count = parts.length;
  // What only has words in it or on it is no floor and no sky.
  const firstShape = parts.findIndex(({ object }) => !isLabel(object));
  while (count > 1) {
    const largest = parts[count - 1];
    const rest = upTo[count - 2];
    if (
      largest === undefined ||
      rest === undefined ||
      firstShape >= count - 1 ||
      largest.reach < reachOf(rest) * (largest.flat ? FLOOR : SKY)
    ) {
      break;
    }
    count -= 1;
  }
  const box = upTo[count - 1];
  const each = Math.max(8, Math.floor(MOST_POINTS / count));
  const points = parts.slice(0, count).flatMap((part) => {
    const [wide, tall] = share(part.object).map((one) => Math.min(one, MOST_WORDS));
    return pointsOf(part, each).map((at) => ({ at, wide: wide ?? 0, tall: tall ?? 0 }));
  });
  return box && { box, points };
}

/** A point as the camera sees it: to its right, above its middle, and towards it. */
interface Seen {
  readonly right: number;
  readonly above: number;
  readonly near: number;
  readonly wide: number;
  readonly tall: number;
}

/** The points as seen from a direction, measured from the target. */
function seenFrom(
  points: readonly Point[],
  target: Vector3,
  up: Vector3,
  from: Vector3,
  turning: boolean,
): Seen[] {
  const right = new Vector3().crossVectors(up, from).normalize();
  const above = new Vector3().crossVectors(from, right).normalize();
  return points.flatMap(({ at: point, wide, tall }) => {
    const at = point.clone().sub(target);
    const see = (side: number, over: number, near: number): Seen => ({
      right: side,
      above: over,
      near,
      wide,
      tall,
    });
    const now = see(at.dot(right), at.dot(above), at.dot(from));
    if (!turning) {
      return [now];
    }
    // While the camera goes around, each point comes to all sides in turn.
    const height = at.dot(up);
    const far = Math.sqrt(Math.max(0, at.lengthSq() - height * height));
    const [rise, reach] = [height * above.dot(up), height * from.dot(up)];
    const [tilt, lean] = [far * from.dot(up), far * above.dot(up)];
    return [
      see(far, rise, reach),
      see(-far, rise, reach),
      see(0, rise - tilt, reach + lean),
      see(0, rise + tilt, reach - lean),
    ];
  });
}

function range(values: readonly number[]): readonly [number, number] {
  return values.reduce<[number, number]>(
    ([least, most], value) => [Math.min(least, value), Math.max(most, value)],
    [Infinity, -Infinity],
  );
}

/** What a camera looks at that its code turned towards something. */
function targetOf(camera: Camera, controls: OrbitControls, centre: Vector3): Vector3 {
  if (controls.target.lengthSq() > 0) {
    return controls.target.clone();
  }
  // Never turned, it would look straight ahead, past a scene that is not in front of it.
  if (camera.quaternion.w === 1) {
    return centre;
  }
  const ahead = camera.getWorldDirection(new Vector3());
  const depth = centre.clone().sub(camera.position).dot(ahead);
  return camera.position.clone().addScaledVector(ahead, Math.max(depth, camera.near * 10));
}

export function isPerspective(camera: Camera): camera is PerspectiveCamera {
  return camera.isPerspectiveCamera === true;
}

/** Whether a camera shows what is far as large as what is near. */
export function isFlat(camera: Camera): camera is OrthographicCamera {
  return camera.isOrthographicCamera === true;
}

export function fitCamera(camera: Camera, controls: OrbitControls, content: Content): void {
  const { box, points } = content;
  const centre = box.getCenter(new Vector3());
  const untouched = camera.position.lengthSq() === 0 && camera.quaternion.w === 1;
  const size = box.getSize(new Vector3());
  const reach = Math.max(size.length() / 2, 1e-3);
  const target = untouched ? centre : targetOf(camera, controls, centre);
  const from = untouched
    ? new Vector3(...(size.z < reach * 0.05 ? FROM_FRONT : FROM))
    : camera.position.clone().sub(target);
  const now = from.length();
  from.normalize();
  const look = (): Seen[] => seenFrom(points, target, camera.up, from, controls.autoRotate);
  let distance = untouched ? reach * 3 : now;
  if (isPerspective(camera)) {
    const up = Math.tan((camera.fov * Math.PI) / 360) / camera.zoom;
    const across = up * camera.aspect;
    const whole = (): number =>
      Math.max(
        reach * 0.1,
        range(
          look().map(
            ({ right, above, near, wide, tall }) =>
              near +
              ROOM *
                Math.max(Math.abs(right) / across / (1 - wide), Math.abs(above) / up / (1 - tall)),
          ),
        )[1],
      );
    if (untouched) {
      distance = whole();
      // What is near looks larger, so the middle of the picture is not the middle of the
      // scene. Each round comes closer to it.
      for (let round = 0; round < 3; round += 1) {
        const seen = look();
        const [left, right] = range(seen.map((one) => one.right / (distance - one.near)));
        const [below, above] = range(seen.map((one) => one.above / (distance - one.near)));
        const side = new Vector3().crossVectors(camera.up, from).normalize();
        const over = new Vector3().crossVectors(from, side);
        target.addScaledVector(over, ((below + above) / 2) * distance);
        // A scene that turns keeps its axis in the middle.
        if (!controls.autoRotate) {
          target.addScaledVector(side, ((left + right) / 2) * distance);
        }
        distance = whole();
      }
    } else {
      const wanted = whole();
      if (wanted > now && wanted < now * MOST_BACK && !box.containsPoint(camera.position)) {
        distance = wanted;
      }
    }
  } else if (isFlat(camera)) {
    const { top, bottom, left, right } = camera;
    const zoom = range(
      look().map((one) =>
        Math.min(
          ((right - left) * (1 - one.wide)) / 2 / ROOM / Math.max(Math.abs(one.right), 1e-6),
          ((top - bottom) * (1 - one.tall)) / 2 / ROOM / Math.max(Math.abs(one.above), 1e-6),
        ),
      ),
    )[0];
    if (untouched || zoom < camera.zoom) {
      camera.zoom = zoom;
    }
  }
  controls.target.copy(target);
  camera.position.copy(target).addScaledVector(from, distance);
  camera.near = Math.min(camera.near, distance / 50);
  camera.far = Math.max(camera.far, (distance + reach) * 10);
  camera.updateProjectionMatrix();
  if (controls.minDistance === 0 && controls.maxDistance === Infinity) {
    controls.minDistance = distance * 0.15;
    controls.maxDistance = distance * 6;
  }
  controls.update();
}
