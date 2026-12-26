import { describe, expect, it } from 'vitest';
import type { TerrainMetadata } from '../types/terrain';
import { terrainDrapePoints, terrainSurfaceElevation } from '../geo/terrain/terrainSurface';
const metadata = {
  grid: { shape: [2, 2] },
  grid_transform: { a: 1, b: 0, c: -0.5, d: 0, e: 1, f: -0.5 }
} as TerrainMetadata;
describe('terrain display surface', () => {
  it('matches the actual mesh diagonal instead of floating above a saddle', () => {
    const grid = new Float32Array([0, 0, 0, 100]);
    expect(terrainSurfaceElevation(grid, metadata, 0.5, 0.5)).toBe(0);
    expect(terrainSurfaceElevation(grid, metadata, 0.75, 0.75)).toBe(50);
    expect(terrainSurfaceElevation(grid, metadata, 1, 1)).toBe(100);
  });
  it('keeps holes and never extends the mesh beyond its outer vertices', () => {
    expect(terrainSurfaceElevation(new Float32Array([0, 0, 0, NaN]), metadata, 0.1, 0.1)).toBeUndefined();
    expect(terrainSurfaceElevation(new Float32Array([0, 0, 0, 100]), metadata, -0.1, 0)).toBeUndefined();
  });
  it('splits at the triangle ridge without changing the road planimetry', () => {
    const points = terrainDrapePoints(
      [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 }
      ],
      [metadata]
    );
    expect(points).toContainEqual({ x: 0.5, y: 0.5 });
    expect(points.every((p) => p.y === 0.5)).toBe(true);
    expect(points[0]).toEqual({ x: 0, y: 0.5 });
    expect(points.at(-1)).toEqual({ x: 1, y: 0.5 });
  });
});
