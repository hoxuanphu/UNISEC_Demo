import type { ProjectedPoint } from './projection';

/** Planimetric length in the projected CRS linear unit. */
const lengths = new WeakMap<readonly ProjectedPoint[], number>();
/** Road paths never change in place, so routing may ask for the same length thousands of times. */
export function projectedPathLength(points: readonly ProjectedPoint[]): number {
  const known = lengths.get(points);
  if (known !== undefined) return known;
  let length = 0;
  for (let i = 1; i < points.length; i += 1)
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  lengths.set(points, length);
  return length;
}
