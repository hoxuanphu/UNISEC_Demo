import { describe, it, expect } from 'vitest';
import { surfaceLineGeometry, stabiliseSurfaceLine } from './surfaceLine';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
describe('terrain line GPU input', () => {
  it('removes float-collapsed intersections without shifting the surviving vertices', () => {
    const geometry = surfaceLineGeometry([20000, 0, 20000, 20000.0001, 0, 20000.0001, 20020, 1, 20030]);
    const start = geometry.attributes.instanceStart,
      end = geometry.attributes.instanceEnd;
    expect(start.count).toBe(1);
    expect([start.getX(0), start.getY(0), start.getZ(0)]).toEqual([20000, 0, 20000]);
    expect([end.getX(0), end.getY(0), end.getZ(0)]).toEqual([20020, 1, 20030]);
    geometry.dispose();
  });
  it('does not create a segment from a collapsed line and rejects non-finite input', () => {
    const geometry = surfaceLineGeometry([1, 2, 3, 1, 2, 3]);
    expect(geometry.instanceCount).toBe(0);
    geometry.dispose();
    expect(() => surfaceLineGeometry([1, 2, 3, NaN, 2, 3])).toThrow();
  });
  it('preserves material opacity in both antialiased cap shader branches', () => {
    const material = stabiliseSurfaceLine(new LineMaterial());
    const shader = {
      vertexShader: '// clip space\ndir = normalize( dir );',
      fragmentShader:
        'alpha = 1.0 - smoothstep( 0.5 - dnorm, 0.5 + dnorm, norm );\nalpha = 1.0 - smoothstep( 1.0 - dlen, 1.0 + dlen, len2 );'
    } as Parameters<typeof material.onBeforeCompile>[0];
    material.onBeforeCompile(shader, null as unknown as Parameters<typeof material.onBeforeCompile>[1]);
    expect(shader.fragmentShader.match(/alpha = opacity \*/g)).toHaveLength(2);
    expect(material.alphaToCoverage).toBe(true);
    expect(material.depthTest).toBe(true);
    material.dispose();
  });
  it('removes collinear 3D intermediates while keeping elevation deflections above tolerance', () => {
    const flat = surfaceLineGeometry([0, 10, 0, 10, 10.05, 0, 20, 10, 0, 30, 9.9, 0, 40, 10, 0]);
    const flatStart = flat.attributes.instanceStart,
      flatEnd = flat.attributes.instanceEnd;
    expect(flatStart.count).toBe(1);
    expect([flatStart.getX(0), flatStart.getY(0), flatStart.getZ(0)]).toEqual([0, 10, 0]);
    expect([flatEnd.getX(0), flatEnd.getY(0), flatEnd.getZ(0)]).toEqual([40, 10, 0]);
    flat.dispose();

    const ridge = surfaceLineGeometry([0, 10, 0, 10, 10.25, 0, 20, 10.5, 0, 30, 10.25, 0, 40, 10, 0]);
    const ridgeStart = ridge.attributes.instanceStart,
      ridgeEnd = ridge.attributes.instanceEnd;
    expect(ridgeStart.count).toBe(2);
    expect([ridgeStart.getX(0), ridgeStart.getY(0), ridgeStart.getZ(0)]).toEqual([0, 10, 0]);
    expect([ridgeEnd.getX(0), ridgeEnd.getY(0), ridgeEnd.getZ(0)]).toEqual([20, 10.5, 0]);
    expect([ridgeEnd.getX(1), ridgeEnd.getY(1), ridgeEnd.getZ(1)]).toEqual([40, 10, 0]);
    ridge.dispose();

    const relaxed = surfaceLineGeometry([0, 10, 0, 10, 10.25, 0, 20, 10.5, 0, 30, 10.25, 0, 40, 10, 0], 0.6);
    const relaxedStart = relaxed.attributes.instanceStart,
      relaxedEnd = relaxed.attributes.instanceEnd;
    expect(relaxedStart.count).toBe(1);
    expect([relaxedStart.getX(0), relaxedStart.getY(0), relaxedStart.getZ(0)]).toEqual([0, 10, 0]);
    expect([relaxedEnd.getX(0), relaxedEnd.getY(0), relaxedEnd.getZ(0)]).toEqual([40, 10, 0]);
    relaxed.dispose();
  });
  it('keeps road width in screen units and depth-tests against the terrain', () => {
    const material = stabiliseSurfaceLine(new LineMaterial({ linewidth: 1.8, depthTest: true }));
    expect(material.worldUnits).toBe(false);
    expect(material.depthTest).toBe(true);
    expect(material.linewidth).toBe(1.8);
    material.dispose();
  });
});
