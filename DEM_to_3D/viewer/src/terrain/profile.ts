import type { ProjectedPoint } from '../geo/projection';
import type { TerrainMetadata } from '../types/terrain';
import type { TerrainTile } from './analysisTerrain';
import { sampleTiles } from './analysisTerrain';
import { strictBilinearSample } from './elevationGrid';

export type ElevationSampler = (
  x: number,
  y: number
) => { elevation?: number; pixel?: { row: number; column: number } };

export type ProfileSample = {
  index: number;
  distance: number;
  projected: ProjectedPoint;
  elevation?: number;
  pixel?: { row: number; column: number };
  /** true when the elevation was gap-filled (linear interpolation across a nodata run), not measured. */
  gapFilled?: boolean;
};

export type SurfaceProfile = {
  geometry?: 'line' | 'route';
  start: ProjectedPoint;
  end: ProjectedPoint;
  length: number;
  azimuth: number;
  sampleInterval: number;
  samples: ProfileSample[];
  segments: number[][];
};

function buildDistances(length: number, interval: number): number[] {
  const distances: number[] = [0];
  for (let distance = interval; distance < length; distance += interval) distances.push(distance);
  if (length > 0) distances.push(length);
  return distances;
}

export function splitValidSegments(samples: ProfileSample[]): number[][] {
  const segments: number[][] = [];
  let current: number[] = [];
  samples.forEach((sample) => {
    if (sample.elevation === undefined) {
      if (current.length) segments.push(current);
      current = [];
    } else {
      current.push(sample.index);
    }
  });
  if (current.length) segments.push(current);
  return segments;
}

function samplerFromTiles(tiles: readonly TerrainTile[]): ElevationSampler {
  return (x, y) => sampleTiles(tiles, x, y);
}

/**
 * Fill nodata runs by linearly interpolating between the nearest valid samples
 * on each side. Runs touching the line ends (no valid sample on one side) are
 * bridged from/to the single nearest valid sample (flat extrapolation) so the
 * measurement line remains connected. The samples are flagged `gapFilled` so
 * consumers can render them distinctly (e.g. dashed).
 */
export function fillNodataGaps(samples: ProfileSample[]): ProfileSample[] {
  const result = samples.map((sample) => ({ ...sample }));
  let index = 0;
  while (index < result.length) {
    if (result[index].elevation !== undefined) {
      index += 1;
      continue;
    }
    let runEnd = index;
    while (runEnd < result.length && result[runEnd].elevation === undefined) runEnd += 1;
    const before = index > 0 ? result[index - 1] : undefined;
    const after = runEnd < result.length ? result[runEnd] : undefined;
    if (before && after && before.elevation !== undefined && after.elevation !== undefined) {
      const span = after.distance - before.distance;
      for (let fill = index; fill < runEnd; fill += 1) {
        const ratio = span > 0 ? (result[fill].distance - before.distance) / span : 0;
        result[fill] = {
          ...result[fill],
          elevation: before.elevation + (after.elevation - before.elevation) * ratio,
          gapFilled: true
        };
      }
    } else {
      // Edge run: hold the nearest valid elevation so the line stays connected.
      const anchor = before ?? after;
      if (anchor?.elevation !== undefined) {
        for (let fill = index; fill < runEnd; fill += 1) {
          result[fill] = { ...result[fill], elevation: anchor.elevation, gapFilled: true };
        }
      }
    }
    index = runEnd;
  }
  return result;
}

export function createSurfaceProfile(
  gridOrTiles: Float32Array | readonly TerrainTile[],
  metadata: TerrainMetadata,
  start: ProjectedPoint,
  end: ProjectedPoint,
  sampleInterval: number
): SurfaceProfile {
  if (!Number.isFinite(sampleInterval) || sampleInterval <= 0)
    throw new Error('sampleInterval must be greater than zero');
  const sampler: ElevationSampler =
    gridOrTiles instanceof Float32Array
      ? (x, y) => strictBilinearSample(gridOrTiles, metadata, { x, y })
      : samplerFromTiles(gridOrTiles);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  const azimuth = length === 0 ? 0 : ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
  const rawSamples = buildDistances(length, sampleInterval).map((distance, index) => {
    const ratio = length === 0 ? 0 : distance / length;
    const projected = { x: start.x + dx * ratio, y: start.y + dy * ratio };
    const sampled = sampler(projected.x, projected.y);
    return { index, distance, projected, elevation: sampled.elevation, pixel: sampled.pixel };
  });
  const samples = rawSamples;
  return { start, end, length, azimuth, sampleInterval, samples, segments: splitValidSegments(samples) };
}

/** Sample the projected road geometry, preserving bends and genuine DEM gaps. */
export function createRouteProfile(
  gridOrTiles: Float32Array | readonly TerrainTile[],
  metadata: TerrainMetadata,
  points: readonly ProjectedPoint[],
  sampleInterval: number
): SurfaceProfile {
  if (points.length < 2 || points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    throw new Error('A route requires at least two finite projected points');
  }
  if (!Number.isFinite(sampleInterval) || sampleInterval <= 0)
    throw new Error('sampleInterval must be greater than zero');
  const sampler: ElevationSampler =
    gridOrTiles instanceof Float32Array
      ? (x, y) => strictBilinearSample(gridOrTiles, metadata, { x, y })
      : samplerFromTiles(gridOrTiles);
  const cumulative = [0];
  for (let i = 1; i < points.length; i++)
    cumulative.push(cumulative[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  const length = cumulative[cumulative.length - 1];
  // Include vertices so a bend cannot be replaced by a chord between samples.
  const distances = [...new Set([...buildDistances(length, sampleInterval), ...cumulative])].sort((a, b) => a - b);
  let segment = 1;
  const samples: ProfileSample[] = distances.map((distance, index) => {
    while (segment < points.length - 1 && cumulative[segment] <= distance) segment++;
    const span = cumulative[segment] - cumulative[segment - 1];
    const ratio = span > 0 ? (distance - cumulative[segment - 1]) / span : 0;
    const a = points[segment - 1],
      b = points[segment];
    const projected = { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio };
    return { index, distance, projected, ...sampler(projected.x, projected.y) };
  });
  const start = points[0],
    end = points[points.length - 1];
  const azimuth = ((Math.atan2(end.x - start.x, end.y - start.y) * 180) / Math.PI + 360) % 360;
  return {
    geometry: 'route',
    start,
    end,
    length,
    azimuth,
    sampleInterval,
    samples,
    segments: splitValidSegments(samples)
  };
}
