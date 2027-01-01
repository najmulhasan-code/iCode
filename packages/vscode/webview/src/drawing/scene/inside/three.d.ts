/**
 * The part of Three.js that the setting of a scene uses. The package comes
 * without types of its own.
 */
declare module 'three' {
  export class Vector3 {
    constructor(x?: number, y?: number, z?: number);
    x: number;
    y: number;
    z: number;
    set(x: number, y: number, z: number): this;
    copy(from: Vector3): this;
    clone(): Vector3;
    add(other: Vector3): this;
    sub(other: Vector3): this;
    addScaledVector(other: Vector3, scale: number): this;
    multiplyScalar(scale: number): this;
    crossVectors(a: Vector3, b: Vector3): this;
    normalize(): this;
    applyMatrix4(matrix: Matrix4): this;
    project(camera: Camera): this;
    fromBufferAttribute(from: Points, at: number): this;
    dot(other: Vector3): number;
    length(): number;
    lengthSq(): number;
    distanceTo(other: Vector3): number;
    equals(other: Vector3): boolean;
    toArray(): number[];
    fromArray(parts: readonly number[], offset?: number): this;
  }
  export class Matrix4 {
    readonly elements: readonly number[];
  }
  export class Box3 {
    constructor(min?: Vector3, max?: Vector3);
    min: Vector3;
    max: Vector3;
    isEmpty(): boolean;
    union(other: Box3): this;
    clone(): Box3;
    applyMatrix4(matrix: Matrix4): this;
    getCenter(into: Vector3): Vector3;
    getSize(into: Vector3): Vector3;
    containsPoint(point: Vector3): boolean;
  }
  /** The positions of the points of a shape. */
  interface Points {
    readonly count: number;
  }
  interface Shaped {
    readonly attributes?: { readonly position?: Points };
    readonly boundingBox?: Box3 | null;
    computeBoundingBox?(): void;
  }
  export class Object3D implements Shaped {
    readonly geometry?: Shaped;
    readonly material?: { readonly sizeAttenuation?: boolean };
    readonly matrixWorld: Matrix4;
    readonly boundingBox?: Box3 | null;
    computeBoundingBox?(): void;
    readonly children: readonly Object3D[];
    readonly parent: Object3D | null;
    readonly position: Vector3;
    readonly scale: Vector3;
    readonly up: Vector3;
    readonly quaternion: { readonly w: number };
    visible: boolean;
    castShadow: boolean;
    renderOrder: number;
    readonly isInstancedMesh?: boolean;
    readonly isSprite?: boolean;
    readonly isLight?: boolean;
    readonly isScene?: boolean;
    readonly isAmbientLight?: boolean;
    readonly isHemisphereLight?: boolean;
    add(...objects: Object3D[]): this;
    removeFromParent(): this;
    clear(): this;
    lookAt(target: Vector3): void;
    traverse(each: (object: Object3D) => void): void;
    traverseVisible(each: (object: Object3D) => void): void;
    updateWorldMatrix(parents: boolean, children: boolean): void;
    getWorldPosition(into: Vector3): Vector3;
    getWorldScale(into: Vector3): Vector3;
    getWorldDirection(into: Vector3): Vector3;
  }
  export class Scene extends Object3D {
    background: unknown;
    environment: Texture | null;
    environmentIntensity: number;
  }
  export class Camera extends Object3D {
    updateMatrixWorld(): void;
    near: number;
    far: number;
    zoom: number;
    readonly isPerspectiveCamera?: boolean;
    readonly isOrthographicCamera?: boolean;
    readonly projectionMatrix: Matrix4;
    updateProjectionMatrix(): void;
  }
  export class PerspectiveCamera extends Camera {
    constructor(fov?: number, aspect?: number, near?: number, far?: number);
    fov: number;
    aspect: number;
  }
  export class OrthographicCamera extends Camera {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }
  export class HemisphereLight extends Object3D {
    constructor(sky?: number, ground?: number, intensity?: number);
  }
  export class DirectionalLight extends Object3D {
    constructor(colour?: number, intensity?: number);
    readonly target: Object3D;
    readonly shadow: {
      readonly camera: OrthographicCamera;
      readonly mapSize: { set(width: number, height: number): void };
      normalBias: number;
      radius: number;
    };
  }
  export class Texture {
    colorSpace: string;
  }
  export class CanvasTexture extends Texture {
    constructor(canvas: HTMLCanvasElement);
  }
  export class SpriteMaterial {
    constructor(parts: {
      map: Texture;
      sizeAttenuation: boolean;
      depthTest: boolean;
      depthWrite: boolean;
      toneMapped: boolean;
    });
    readonly map: Texture | null;
  }
  export class Sprite extends Object3D {
    constructor(material: SpriteMaterial);
  }
  export class PMREMGenerator {
    constructor(renderer: WebGLRenderer);
    fromScene(scene: Scene, blur?: number): { readonly texture: Texture };
    dispose(): void;
  }
  export class WebGLRenderer {
    constructor(parts?: { antialias?: boolean; alpha?: boolean });
    readonly domElement: HTMLCanvasElement;
    readonly debug: {
      onShaderError:
        | ((
            gl: WebGL2RenderingContext,
            program: WebGLProgram,
            vertex: WebGLShader,
            fragment: WebGLShader,
          ) => void)
        | null;
    };
    readonly shadowMap: { enabled: boolean };
    toneMapping: number;
    render(scene: Object3D, camera: Camera): void;
    setSize(width: number, height: number): void;
    setPixelRatio(ratio: number): void;
    getRenderTarget(): unknown;
  }
  export const SRGBColorSpace: string;
  export const NeutralToneMapping: number;
}

declare module 'three/addons/controls/OrbitControls.js' {
  import type { Camera, Vector3 } from 'three';
  export class OrbitControls {
    constructor(camera: Camera, element?: HTMLElement | null);
    object: Camera;
    readonly target: Vector3;
    autoRotate: boolean;
    enableDamping: boolean;
    readonly mouseButtons: { RIGHT: number | null };
    minDistance: number;
    maxDistance: number;
    addEventListener(name: 'change', told: () => void): void;
    update(seconds?: number): boolean;
    dispose(): void;
    saveState(): void;
    reset(): void;
    rotateLeft(angle: number): void;
    rotateUp(angle: number): void;
    dollyIn(scale: number): void;
    dollyOut(scale: number): void;
  }
}

declare module 'three/addons/postprocessing/EffectComposer.js' {
  import type { WebGLRenderer } from 'three';
  export class EffectComposer {
    constructor(renderer: WebGLRenderer, target?: unknown);
    render(): void;
    setSize(width: number, height: number): void;
    setPixelRatio(ratio: number): void;
  }
}

declare module 'three/addons/environments/RoomEnvironment.js' {
  import { Scene } from 'three';
  export class RoomEnvironment extends Scene {}
}

declare module 'three/addons/*' {
  const parts: Record<string, unknown>;
  export = parts;
}
