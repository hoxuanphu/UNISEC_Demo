import { describe, expect, it } from 'vitest';
import { householdPath, type FootSearch } from './householdPath';
import { validateMetadata } from './validation';
import source from '../../public/terrain/che_tao_v2_tex.terrain.json';
import { lastApproachPoint } from '../features/routes/useHouseholdApproach';

const point = (x: number, y: number) => ({ x, y });
function fixture(): FootSearch {
  const base = validateMetadata(source);
  const metadata = {
    ...base,
    grid: { ...base.grid, shape: [21, 21] as [number, number] },
    grid_transform: { ...base.grid_transform, a: 10, e: -10, c: -5, f: 205 }
  };
  return {
    start: point(20, 100),
    end: point(180, 100),
    tiles: [{ metadata, grid: new Float32Array(441).fill(200) }],
    barriers: []
  };
}

describe('household walking suggestions', () => {
  it('joins exact endpoints on flat terrain and reports directional ascent on a ramp', () => {
    const request = fixture();
    request.tiles[0].grid.forEach((_, i, grid) => {
      grid[i] = 200 + (i % 21);
    });
    const path = householdPath(request)!;
    expect(path.points[0]).toEqual(request.start);
    expect(path.points.at(-1)).toEqual(request.end);
    expect(path.lengthM).toBeCloseTo(160);
    expect(path.maxGrade).toBeCloseTo(0.1);
    expect(path.ascentM).toBeCloseTo(16);
    expect(householdPath({ ...request, start: request.end, end: request.start })!.descentM).toBeCloseTo(16);
  });
  it('takes a short detour around a steep ridge instead of crossing its peak', () => {
    const request = fixture();
    for (let r = 8; r <= 12; r++) request.tiles[0].grid[r * 21 + 10] = 280;
    const path = householdPath(request)!;
    expect(path.lengthM).toBeGreaterThan(160);
    expect(path.maxGrade).toBe(0);
  });
  it('cannot jump an unsampled thin polygon, NoData stripe or unknown CRS', () => {
    const request = fixture(),
      ring = [point(93, -1), point(94, -1), point(94, 201), point(93, 201)];
    expect(householdPath({ ...request, barriers: [{ ring }] })).toBeNull();
    const start = lastApproachPoint([point(20, 100), point(93.5, 100)], [{ ring }]);
    expect(start.x).toBeLessThan(93);
    for (let r = 0; r < 21; r++) request.tiles[0].grid[r * 21 + 10] = NaN;
    expect(householdPath(request)).toBeNull();
    request.tiles[0].grid.fill(200);
    request.tiles[0].metadata.crs = { ...request.tiles[0].metadata.crs, code: 4326 };
    expect(householdPath(request)).toBeNull();
  });
});
