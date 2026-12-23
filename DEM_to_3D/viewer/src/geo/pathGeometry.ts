import type { ProjectedPoint } from './projection';

/** Planimetric length in the projected CRS linear unit. */
export function projectedPathLength(points: readonly ProjectedPoint[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i += 1)
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  return length;
}
