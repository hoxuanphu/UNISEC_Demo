import type { FootPath } from '../../types/dear';
import type { TerrainTile } from '../../contracts/terrain';
import { terrainDrapePoints, terrainSurfaceElevation } from './terrainSurface';
import { withinArea } from '../areaGeometry';
import { roadAreaContact } from '../geometry/areaContact';
import { isSupportedProjectedCrs } from '../projection/projector';

export type { FootPath };
type Point = { x: number; y: number };
export type FootBarrier = { ring: Point[]; holes?: Point[][] };
export type FootSearch = {
  start: Point;
  end: Point;
  tiles: TerrainTile[];
  barriers: FootBarrier[];
  maxSpanM?: number;
  /** Reference grade at which slope cost doubles (0.2 for foot, ~0.12 for vehicle). */
  gradeRef?: number;
  /** When true (default), strictly minimise DEM landslide-risk slope exposure before shortest distance. */
  safetyFirst?: boolean;
  /** DEM 2D terrain slope angle (degrees) above which terrain carries landslide risk. Defaults to 30°. */
  maxSafeSlopeDeg?: number;
};

export const DEFAULT_SAFE_DEM_SLOPE_DEG = 30;
const HAZARD_EPS = 1e-6;
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

type Entry = { id: number; hazard: number; priority: number };
function entryLess(a: Entry, b: Entry): boolean {
  if (Math.abs(a.hazard - b.hazard) > HAZARD_EPS) return a.hazard < b.hazard;
  return a.priority < b.priority;
}

class Frontier {
  items: Entry[] = [];
  push(entry: Entry) {
    let i = this.items.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!entryLess(entry, this.items[parent])) break;
      this.items[i] = this.items[parent];
      i = parent;
    }
    this.items[i] = entry;
  }
  pop() {
    const first = this.items[0],
      last = this.items.pop()!;
    if (this.items.length) {
      let i = 0;
      while (2 * i + 1 < this.items.length) {
        let child = 2 * i + 1;
        if (this.items[child + 1] && entryLess(this.items[child + 1], this.items[child])) child++;
        if (!entryLess(this.items[child], last)) break;
        this.items[i] = this.items[child];
        i = child;
      }
      this.items[i] = last;
    }
    return first.id;
  }
}

function sampleElevation(tiles: readonly TerrainTile[], x: number, y: number): number | undefined {
  for (const { grid, metadata } of tiles) {
    const z = terrainSurfaceElevation(grid, metadata, x, y);
    if (z !== undefined) return z;
  }
  return undefined;
}

/**
 * Compute true 2D DEM terrain slope angle in degrees at projected point (x, y)
 * using central finite differences (falling back to one-sided differences near edges).
 * Unlike along-path grade, this detects steep cross-slopes prone to landslides.
 */
export function terrainSlopeDegrees(
  tiles: readonly TerrainTile[],
  x: number,
  y: number,
  stepM: number
): number | undefined {
  const zc = sampleElevation(tiles, x, y);
  if (zc === undefined) return undefined;
  const h = Math.max(2, stepM);
  const zR = sampleElevation(tiles, x + h, y);
  const zL = sampleElevation(tiles, x - h, y);
  const zU = sampleElevation(tiles, x, y + h);
  const zD = sampleElevation(tiles, x, y - h);
  let dzdx = 0;
  if (zR !== undefined && zL !== undefined) dzdx = (zR - zL) / (2 * h);
  else if (zR !== undefined) dzdx = (zR - zc) / h;
  else if (zL !== undefined) dzdx = (zc - zL) / h;
  let dzdy = 0;
  if (zU !== undefined && zD !== undefined) dzdy = (zU - zD) / (2 * h);
  else if (zU !== undefined) dzdy = (zU - zc) / h;
  else if (zD !== undefined) dzdy = (zc - zD) / h;
  return (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
}

/**
 * Safety-first lexicographic A* on a local metric lattice aligned to the two exact endpoints.
 * Primary objective: minimise exposure to DEM landslide-risk slopes (> maxSafeSlopeDeg) while
 * forbidding mapped/reported landslide barriers.
 * Secondary objective (only among equally safe / zero-danger paths): shortest gentle-slope path.
 */
export function householdPath({
  start,
  end,
  tiles,
  barriers,
  maxSpanM = 5000,
  gradeRef = 0.2,
  safetyFirst = true,
  maxSafeSlopeDeg = DEFAULT_SAFE_DEM_SLOPE_DEG
}: FootSearch): FootPath | null {
  const span = distance(start, end);
  if (!Number.isFinite(span) || span < 0.01 || span > maxSpanM || !tiles.length) return null;
  const refGrade = Number.isFinite(gradeRef) && gradeRef > 0 ? gradeRef : 0.2;
  const safeSlopeDeg =
    Number.isFinite(maxSafeSlopeDeg) && maxSafeSlopeDeg > 0 ? maxSafeSlopeDeg : DEFAULT_SAFE_DEM_SLOPE_DEG;
  const frames = tiles.map((t) => t.metadata);
  const tileCrs = frames.map((m) => `${m.crs.authority.toUpperCase()}:${m.crs.code}`);
  if (frames.some((m, i) => !m.analysis_supported || !isSupportedProjectedCrs(tileCrs[i]) || tileCrs[i] !== tileCrs[0]))
    return null;
  const elevation = (p: Point) => sampleElevation(tiles, p.x, p.y);
  if (elevation(start) === undefined || elevation(end) === undefined) return null;

  const resolution = Math.min(
    ...frames.map(({ grid_transform: t }) => Math.min(Math.hypot(t.a, t.d), Math.hypot(t.b, t.e)))
  );
  const slopeStep = Math.max(5, Math.min(30, resolution));

  const inside = (p: Point, b: FootBarrier) => withinArea(p, b.ring) && !b.holes?.some((h) => withinArea(p, h));
  if (barriers.some((b) => b.ring.length >= 3 && (inside(start, b) || inside(end, b)))) return null;
  const obstacles = barriers
    .filter((b) => b.ring.length >= 3)
    .map((b) => ({
      ...b,
      left: Math.min(...b.ring.map((p) => p.x)),
      right: Math.max(...b.ring.map((p) => p.x)),
      bottom: Math.min(...b.ring.map((p) => p.y)),
      top: Math.max(...b.ring.map((p) => p.y))
    }));

  // Index narrow road exclusions once. Large polygons stay in the global list.
  const cell = (n: number) => Math.floor(n / 200);
  const buckets = new Map<string, typeof obstacles>();
  const wide: typeof obstacles = [];
  for (const obstacle of obstacles) {
    const x0 = cell(obstacle.left),
      x1 = cell(obstacle.right),
      y0 = cell(obstacle.bottom),
      y1 = cell(obstacle.top);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 64) {
      wide.push(obstacle);
      continue;
    }
    for (let i = x0; i <= x1; i++)
      for (let j = y0; j <= y1; j++) {
        const key = i + ',' + j;
        const list = buckets.get(key) ?? [];
        list.push(obstacle);
        buckets.set(key, list);
      }
  }
  const edge = (a: Point, b: Point) => {
    const intersects = (list: typeof obstacles) =>
      list.some(
        (o) =>
          o.left <= Math.max(a.x, b.x) &&
          o.right >= Math.min(a.x, b.x) &&
          o.bottom <= Math.max(a.y, b.y) &&
          o.top >= Math.min(a.y, b.y) &&
          roadAreaContact([a, b], o.ring, o.holes)?.distanceM === 0
      );
    if (intersects(wide)) return null;
    for (let i = cell(Math.min(a.x, b.x)); i <= cell(Math.max(a.x, b.x)); i++) {
      for (let j = cell(Math.min(a.y, b.y)); j <= cell(Math.max(a.y, b.y)); j++) {
        const list = buckets.get(i + ',' + j);
        if (list && intersects(list)) return null;
      }
    }
    // Sample every crossed DEM triangle and its interior. A diagonal cannot
    // jump a masked cell or average away a ridge between equal-height endpoints.
    const samples = terrainDrapePoints([a, b], frames);
    let previous = elevation(a),
      cost = 0,
      hazard = 0,
      hazardLengthM = 0,
      maxGrade = 0,
      maxSlopeDeg = 0,
      ascentM = 0;
    if (previous === undefined) return null;
    for (let i = 1; i < samples.length; i++) {
      const z = elevation(samples[i]);
      if (z === undefined) return null;
      const run = distance(samples[i - 1], samples[i]);
      if (run < 1e-6) continue;
      const grade = Math.abs(z - previous) / run;
      // Grade equal to refGrade costs twice a level metre, in either direction.
      cost += run * (1 + (grade / refGrade) ** 2);
      maxGrade = Math.max(maxGrade, grade);
      ascentM += Math.max(0, z - previous);

      const midX = (samples[i - 1].x + samples[i].x) * 0.5;
      const midY = (samples[i - 1].y + samples[i].y) * 0.5;
      const slopeDeg = terrainSlopeDegrees(tiles, midX, midY, slopeStep) ?? (Math.atan(grade) * 180) / Math.PI;
      maxSlopeDeg = Math.max(maxSlopeDeg, slopeDeg);
      if (safetyFirst && slopeDeg > safeSlopeDeg) {
        const excess = slopeDeg - safeSlopeDeg;
        hazard += run * (1 + (excess / 5) ** 2);
        hazardLengthM += run;
      }
      previous = z;
    }
    return { cost, hazard, hazardLengthM, maxGrade, maxSlopeDeg, ascentM };
  };

  const longSpan = span > 5000;
  const spacing = Math.max(5, Math.min(30, resolution), span / (longSpan ? 120 : 200));
  const steps = Math.ceil(span / spacing),
    step = span / steps;
  const margin = Math.min(longSpan ? 40 : 60, Math.ceil(Math.max(200, span * (longSpan ? 0.4 : 0.5)) / step));
  const width = steps + 1 + 2 * margin,
    size = width * (1 + 2 * margin);
  const source = margin * width + margin,
    target = source + steps;
  const dx = (end.x - start.x) / steps,
    dy = (end.y - start.y) / steps;
  const point = (id: number) => {
    if (id === source) return start;
    if (id === target) return end;
    const i = (id % width) - margin,
      j = Math.floor(id / width) - margin;
    return { x: start.x + i * dx - j * dy, y: start.y + i * dy + j * dx };
  };

  const hazards = new Float64Array(size).fill(Infinity);
  const costs = new Float64Array(size).fill(Infinity);
  const parent = new Int32Array(size).fill(-1),
    closed = new Uint8Array(size);
  const queue = new Frontier();
  hazards[source] = 0;
  costs[source] = 0;
  queue.push({ id: source, hazard: 0, priority: span });

  const better = (h1: number, c1: number, h2: number, c2: number) => {
    if (Math.abs(h1 - h2) > HAZARD_EPS) return h1 < h2;
    return c1 < c2 - 1e-9;
  };

  while (queue.items.length) {
    const id = queue.pop();
    if (closed[id]) continue;
    if (id === target) {
      const points: Point[] = [];
      for (let p = id; p !== -1; p = parent[p]) points.push(point(p));
      points.reverse();
      let lengthM = 0,
        maxGrade = 0,
        maxSlopeDeg = 0,
        ascentM = 0,
        hazardLengthM = 0;
      for (let i = 1; i < points.length; i++) {
        const segment = edge(points[i - 1], points[i])!;
        lengthM += distance(points[i - 1], points[i]);
        maxGrade = Math.max(maxGrade, segment.maxGrade);
        maxSlopeDeg = Math.max(maxSlopeDeg, segment.maxSlopeDeg);
        ascentM += segment.ascentM;
        hazardLengthM += segment.hazardLengthM;
      }
      const descentM = Math.max(0, ascentM + elevation(start)! - elevation(end)!);
      return { points, lengthM, maxGrade, maxSlopeDeg, hazardLengthM, ascentM, descentM };
    }
    closed[id] = 1;
    const a = point(id);
    for (let r = -1; r <= 1; r++)
      for (let c = -1; c <= 1; c++) {
        const next = id + r * width + c;
        if ((id % width) + c < 0 || (id % width) + c >= width || next < 0 || next >= size || closed[next]) continue;
        const b = point(next);
        // Admissible lower-bound pruning: cannot beat existing best if even 0 extra hazard & straight distance is worse.
        if (!better(hazards[id], costs[id] + distance(a, b), hazards[next], costs[next])) continue;
        const segment = edge(a, b);
        if (!segment) continue;
        const nextHazard = hazards[id] + segment.hazard;
        const nextCost = costs[id] + segment.cost;
        if (!better(nextHazard, nextCost, hazards[next], costs[next])) continue;
        hazards[next] = nextHazard;
        costs[next] = nextCost;
        parent[next] = id;
        queue.push({ id: next, hazard: nextHazard, priority: nextCost + distance(b, end) });
      }
  }
  return null;
}

/** Combine consecutive terrain path legs into a single multi-stop path. */
export function combineFootPaths(paths: readonly FootPath[]): FootPath | null {
  if (!paths.length) return null;
  const points: Point[] = [];
  let lengthM = 0,
    ascentM = 0,
    descentM = 0,
    maxGrade = 0,
    maxSlopeDeg = 0,
    hazardLengthM = 0;
  for (const path of paths) {
    if (!points.length) {
      points.push(...path.points);
    } else if (path.points.length) {
      const prev = points.at(-1)!;
      const skipFirst = distance(prev, path.points[0]) < 1e-6;
      points.push(...(skipFirst ? path.points.slice(1) : path.points));
    }
    lengthM += path.lengthM;
    ascentM += path.ascentM;
    descentM += path.descentM;
    maxGrade = Math.max(maxGrade, path.maxGrade);
    maxSlopeDeg = Math.max(maxSlopeDeg, path.maxSlopeDeg ?? 0);
    hazardLengthM += path.hazardLengthM ?? 0;
  }
  return { points, lengthM, maxGrade, maxSlopeDeg, hazardLengthM, ascentM, descentM };
}
