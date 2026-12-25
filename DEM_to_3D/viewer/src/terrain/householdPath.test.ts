import { describe, expect, it } from 'vitest';
import { combineFootPaths, householdPath, terrainSlopeDegrees, type FootSearch } from './householdPath';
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
  it('supports spans above 5 km when maxSpanM is raised and combines multi-leg paths', () => {
    const base = validateMetadata(source);
    const metadata = {
      ...base,
      grid: { ...base.grid, shape: [25, 25] as [number, number] },
      grid_transform: { ...base.grid_transform, a: 300, e: -300, c: -150, f: 7350 }
    };
    const tiles = [{ metadata, grid: new Float32Array(25 * 25).fill(200) }];
    const longSearch: FootSearch = {
      start: point(300, 3600),
      end: point(6300, 3600),
      tiles,
      barriers: []
    };
    expect(householdPath(longSearch)).toBeNull();
    const longPath = householdPath({ ...longSearch, maxSpanM: 10_000 })!;
    expect(longPath).not.toBeNull();
    expect(longPath.points[0]).toEqual(longSearch.start);
    expect(longPath.points.at(-1)).toEqual(longSearch.end);

    const leg1 = householdPath({ start: point(300, 3600), end: point(3300, 3600), tiles, barriers: [] })!;
    const leg2 = householdPath({ start: point(3300, 3600), end: point(6300, 3600), tiles, barriers: [] })!;
    const combined = combineFootPaths([leg1, leg2])!;
    expect(combined.points[0]).toEqual(leg1.points[0]);
    expect(combined.points.at(-1)).toEqual(leg2.points.at(-1));
    expect(combined.lengthM).toBeCloseTo(leg1.lengthM + leg2.lengthM);
    expect(combined.ascentM).toBeCloseTo(leg1.ascentM + leg2.ascentM);
    expect(combined.descentM).toBeCloseTo(leg1.descentM + leg2.descentM);
    expect(combined.maxGrade).toBe(Math.max(leg1.maxGrade, leg2.maxGrade));
    expect(combineFootPaths([])).toBeNull();
  });
  it('applies stricter slope avoidance for lower gradeRef (vehicle) and allows exiting a barrier containing start', () => {
    const request = fixture();
    // Place a moderate bump across the middle rows (rows 9..11, col 10 -> ~25% grade across 20 m).
    for (let r = 9; r <= 11; r++) request.tiles[0].grid[r * 21 + 10] = 205;
    const foot = householdPath({ ...request, gradeRef: 0.2 })!;
    const vehicle = householdPath({ ...request, gradeRef: 0.12 })!;
    expect(vehicle.maxGrade).toBeLessThanOrEqual(foot.maxGrade);

    // If start itself sits inside a barrier polygon, path can still leave start without being trapped.
    const enclosingRing = [point(0, 80), point(40, 80), point(40, 120), point(0, 120)];
    expect(householdPath({ ...fixture(), barriers: [{ ring: enclosingRing }] })).not.toBeNull();
  });
  it('strictly avoids steep 2D DEM cross-slope landslide zones (> 30 deg) even with 0% along-path grade', () => {
    const request = fixture();
    // Create a steep cliff wall parallel to the direct line y=100 (row 10):
    // Rows 0..8 are at 200 m, row 9 at 212 m, row 10 at 224 m, rows 11..20 at 224 m ->
    // walking along y=100 (row 10) has 0% along-path grade, yet a ~50° 2D cross-slope!
    // Meanwhile rows 14..18 (south of the scarp) are flat 0° safe ground, requiring a longer detour.
    for (let r = 0; r < 21; r++) {
      for (let c = 0; c < 21; c++) {
        if (c >= 6 && c <= 14) {
          request.tiles[0].grid[r * 21 + c] = r <= 8 ? 200 : r === 9 ? 212 : 224;
        } else {
          request.tiles[0].grid[r * 21 + c] = 200;
        }
      }
    }
    expect(terrainSlopeDegrees(request.tiles, 100, 105, 10)!).toBeGreaterThan(35);
    const safePath = householdPath({ ...request, safetyFirst: true, maxSafeSlopeDeg: 30 })!;
    expect(safePath).not.toBeNull();
    expect(safePath.hazardLengthM).toBe(0);
    expect(safePath.maxSlopeDeg!).toBeLessThanOrEqual(30);
    expect(safePath.lengthM).toBeGreaterThan(160);
  });
});
