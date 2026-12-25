import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { TerrainMetadata } from '../types/terrain';
import cheTao from '../../public/terrain/che_tao_v2_tex.terrain.json';
import laoChai from '../../public/terrain/lao_chai_v2_tex.terrain.json';
import { createGridGeometry } from './gridTerrain';

const metadata = {
  grid: { shape: [3, 3] },
  grid_transform: { a: 10, b: 0, c: 100, d: 0, e: -10, f: 200 },
  world_origin: { x: 115, y: 185 },
  elevation: { base_elevation: 50, exaggeration: 2 }
} as TerrainMetadata;

describe('surface built from an elevation grid', () => {
  it('places pixel centres in the scene and faces them up', () => {
    const geometry = createGridGeometry(metadata, new Float32Array(9).fill(60));
    expect([...geometry.getAttribute('position').array.slice(0, 6)]).toEqual([-10, 20, -10, 0, 20, -10]);
    expect([...geometry.getAttribute('uv').array.slice(0, 4)]).toEqual([0, 0, 0.5, 0]);
    expect([...geometry.getIndex()!.array.slice(0, 6)]).toEqual([0, 3, 1, 1, 3, 4]);
    expect([...geometry.getAttribute('normal').array.slice(0, 3)]).toEqual([0, 1, 0]);
  });

  it('leaves out cells and vertices without elevation', () => {
    const grid = new Float32Array(9).fill(60);
    grid[0] = Number.NaN;
    const geometry = createGridGeometry(metadata, grid);
    expect(geometry.getAttribute('position').count).toBe(8);
    expect(geometry.getIndex()!.count).toBe(18);
  });

  it('rejects a grid that does not match the exported surface', () => {
    const mesh = { file: 'a.glb', vertex_count: 8, triangle_count: 8 };
    expect(() => createGridGeometry({ ...metadata, mesh }, new Float32Array(9).fill(60))).toThrow(/metadata expects 8/);
  });

  it.each([cheTao, laoChai])('matches the exported model of $asset_id', (value) => {
    const file = (name: string) => new URL(`../../public/terrain/${name}`, import.meta.url);
    if (!existsSync(file(value.mesh.file))) return;
    const bytes = readFileSync(file(value.grid.file));
    const grid = new Float32Array(new Uint8Array(bytes).buffer);
    const geometry = createGridGeometry(value as unknown as TerrainMetadata, grid);

    const glb = new Uint8Array(readFileSync(file(value.mesh.file))).buffer;
    const jsonLength = new DataView(glb).getUint32(12, true);
    const model = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLength)));
    const floats = (name: string) => {
      const accessor = model.accessors[model.meshes[0].primitives[0].attributes[name]];
      const start = 28 + jsonLength + model.bufferViews[accessor.bufferView].byteOffset;
      return new Float32Array(glb, start, accessor.count * (name === 'TEXCOORD_0' ? 2 : 3));
    };
    const furthest = (a: ArrayLike<number>, b: ArrayLike<number>) => {
      let max = a.length === b.length ? 0 : Infinity;
      for (let index = 0; index < a.length; index += 1) max = Math.max(max, Math.abs(a[index] - b[index]));
      return max;
    };
    expect(furthest(geometry.getAttribute('position').array, floats('POSITION'))).toBeLessThan(0.01);
    expect(furthest(geometry.getAttribute('uv').array, floats('TEXCOORD_0'))).toBeLessThan(1e-5);
    // Exporters weigh the faces around a vertex differently; the shading must still agree.
    const normals = geometry.getAttribute('normal').array;
    const exported = floats('NORMAL');
    let dot = 0;
    for (let index = 0; index < normals.length; index += 1) dot += normals[index] * exported[index];
    expect(dot / (normals.length / 3)).toBeGreaterThan(0.999);
  });
});
