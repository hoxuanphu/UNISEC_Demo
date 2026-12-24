import type { FootPath } from '../types/dear';
import type { TerrainTile } from './analysisTerrain';
import { terrainDrapePoints, terrainSurfaceElevation } from './terrainSurface';
import { roadAreaContact } from '../domain/roads/roadAreaContact';

export type { FootPath };
type Point = { x: number; y: number };
export type FootBarrier = { ring: Point[]; holes?: Point[][] };
export type FootSearch = { start: Point; end: Point; tiles: TerrainTile[]; barriers: FootBarrier[] };
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

type Entry = { id: number; priority: number };
class Frontier {
  items: Entry[] = [];
  push(entry: Entry) {
    let i = this.items.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent].priority <= entry.priority) break;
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
        if (this.items[child + 1]?.priority < this.items[child].priority) child++;
        if (last.priority <= this.items[child].priority) break;
        this.items[i] = this.items[child];
        i = child;
      }
      this.items[i] = last;
    }
    return first.id;
  }
}

/** A* on a local metric lattice aligned to the two exact endpoints. The
 * straight-line heuristic is admissible because grade penalties are nonnegative.
 * These are suggested walking lines only, never network edges or dispatch orders. */
export function householdPath({ start, end, tiles, barriers }: FootSearch): FootPath | null {
  const span = distance(start, end);
  if (!Number.isFinite(span) || span < 0.01 || span > 5000 || !tiles.length) return null;
  const frames = tiles.map((t) => t.metadata);
  if (frames.some((m) => !m.analysis_supported || m.crs.authority.toUpperCase() !== 'EPSG' || m.crs.code !== 32648))
    return null;
  const elevation = (p: Point) => {
    for (const { grid, metadata } of tiles) {
      const z = terrainSurfaceElevation(grid, metadata, p.x, p.y);
      if (z !== undefined) return z;
    }
    return undefined;
  };
  if (elevation(start) === undefined || elevation(end) === undefined) return null;
  const obstacles = barriers
    .filter((b) => b.ring.length >= 3)
    .map((b) => ({
      ...b,
      left: Math.min(...b.ring.map((p) => p.x)),
      right: Math.max(...b.ring.map((p) => p.x)),
      bottom: Math.min(...b.ring.map((p) => p.y)),
      top: Math.max(...b.ring.map((p) => p.y))
    }));
  const edge = (a: Point, b: Point) => {
    if (
      obstacles.some(
        (o) =>
          o.left <= Math.max(a.x, b.x) &&
          o.right >= Math.min(a.x, b.x) &&
          o.bottom <= Math.max(a.y, b.y) &&
          o.top >= Math.min(a.y, b.y) &&
          roadAreaContact([a, b], o.ring, o.holes)?.distanceM === 0
      )
    )
      return null;
    // Sample every crossed DEM triangle and its interior. A diagonal cannot
    // jump a masked cell or average away a ridge between equal-height endpoints.
    const samples = terrainDrapePoints([a, b], frames);
    let previous = elevation(a),
      cost = 0,
      maxGrade = 0,
      ascentM = 0;
    if (previous === undefined) return null;
    for (let i = 1; i < samples.length; i++) {
      const z = elevation(samples[i]);
      if (z === undefined) return null;
      const run = distance(samples[i - 1], samples[i]);
      if (run < 1e-6) continue;
      const grade = Math.abs(z - previous) / run;
      // A 20% grade costs twice a level metre, in either direction.
      cost += run * (1 + (grade / 0.2) ** 2);
      maxGrade = Math.max(maxGrade, grade);
      ascentM += Math.max(0, z - previous);
      previous = z;
    }
    return { cost, maxGrade, ascentM };
  };
  const resolution = Math.min(
    ...frames.map(({ grid_transform: t }) => Math.min(Math.hypot(t.a, t.d), Math.hypot(t.b, t.e)))
  );
  const spacing = Math.max(5, Math.min(30, resolution), span / 200);
  const steps = Math.ceil(span / spacing),
    step = span / steps;
  const margin = Math.min(60, Math.ceil(Math.max(200, span * 0.5) / step));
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
  const costs = new Float64Array(size).fill(Infinity);
  const parent = new Int32Array(size).fill(-1),
    closed = new Uint8Array(size);
  const queue = new Frontier();
  costs[source] = 0;
  queue.push({ id: source, priority: span });
  while (queue.items.length) {
    const id = queue.pop();
    if (closed[id]) continue;
    if (id === target) {
      const points: Point[] = [];
      for (let p = id; p !== -1; p = parent[p]) points.push(point(p));
      points.reverse();
      let lengthM = 0,
        maxGrade = 0,
        ascentM = 0;
      for (let i = 1; i < points.length; i++) {
        const segment = edge(points[i - 1], points[i])!;
        lengthM += distance(points[i - 1], points[i]);
        maxGrade = Math.max(maxGrade, segment.maxGrade);
        ascentM += segment.ascentM;
      }
      const descentM = Math.max(0, ascentM + elevation(start)! - elevation(end)!);
      return { points, lengthM, maxGrade, ascentM, descentM };
    }
    closed[id] = 1;
    const a = point(id);
    for (let r = -1; r <= 1; r++)
      for (let c = -1; c <= 1; c++) {
        const next = id + r * width + c;
        if ((id % width) + c < 0 || (id % width) + c >= width || next < 0 || next >= size || closed[next]) continue;
        const b = point(next);
        if (costs[id] + distance(a, b) >= costs[next]) continue;
        const segment = edge(a, b);
        if (!segment) continue;
        const cost = costs[id] + segment.cost;
        if (cost >= costs[next]) continue;
        costs[next] = cost;
        parent[next] = id;
        queue.push({ id: next, priority: cost + distance(b, end) });
      }
  }
  return null;
}
