import { describe, expect, it } from 'vitest';
import { CodeMistake, withoutImports } from './code';

const library = { Mesh: 1, OrbitControls: 1 };

describe('the imports of a scene', () => {
  it('become names out of THREE, with every line at its place', () => {
    const code = `import * as THREE from 'three';
import {
  Mesh as Thing,
  OrbitControls,
} from "three/addons/controls/OrbitControls.js";
new Thing();`;
    const lines = withoutImports(code, library).split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[1]).toBe('const Thing = THREE.Mesh; const OrbitControls = THREE.OrbitControls;');
    expect(lines[5]).toBe('new Thing();');
  });

  it.each([
    ["\nimport { FontLoader } from 'three/addons/x.js';", 'FontLoader is not available here'],
    ["\nimport d3 from 'd3';", 'only Three.js can be imported here, not "d3"'],
  ])('name what is not there: %j', (code, text) => {
    let found: unknown;
    try {
      withoutImports(code, library);
    } catch (error) {
      found = error instanceof CodeMistake ? error.mistake : error;
    }
    expect(found).toEqual({ kind: 'ImportError', text, line: 2 });
  });
});
