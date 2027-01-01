import * as core from 'three';
import * as roundedBox from 'three/addons/geometries/RoundedBoxGeometry.js';
import * as convex from 'three/addons/geometries/ConvexGeometry.js';
import * as parametric from 'three/addons/geometries/ParametricGeometry.js';
import * as line from 'three/addons/lines/Line2.js';
import * as lineGeometry from 'three/addons/lines/LineGeometry.js';
import * as lineMaterial from 'three/addons/lines/LineMaterial.js';
import * as lineParts from 'three/addons/lines/LineSegments2.js';
import * as linePartsGeometry from 'three/addons/lines/LineSegmentsGeometry.js';
import * as output from 'three/addons/postprocessing/OutputPass.js';
import * as render from 'three/addons/postprocessing/RenderPass.js';
import * as bloom from 'three/addons/postprocessing/UnrealBloomPass.js';
import * as geometries from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * What the code of a scene finds in `THREE`: all of Three.js, and those of its
 * addons that need no file from elsewhere and that scenes often use.
 */
export const library: Readonly<Record<string, unknown>> = {
  ...core,
  ...roundedBox,
  ...convex,
  ...parametric,
  ...line,
  ...lineGeometry,
  ...lineMaterial,
  ...lineParts,
  ...linePartsGeometry,
  ...output,
  ...render,
  ...bloom,
  ...geometries,
};
