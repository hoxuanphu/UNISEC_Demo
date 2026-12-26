import type { HybridBarrier } from './hybridRoutePlan';
import { roadAreaContact } from './roadAreaContact';
import type { RoadSegment } from '../../types/dear';
import { isRoadCutOff, roadCondition } from './roadConditions';

export function crossesExclusion(points: RoadSegment['points'], barriers: readonly HybridBarrier[]) {
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity;
  for (const p of points) {
    left = Math.min(left, p.x);
    right = Math.max(right, p.x);
    bottom = Math.min(bottom, p.y);
    top = Math.max(top, p.y);
  }
  return barriers.some(
    ({ ring, holes }) =>
      !ring.every((p) => p.x < left) &&
      !ring.every((p) => p.x > right) &&
      !ring.every((p) => p.y < bottom) &&
      !ring.every((p) => p.y > top) &&
      roadAreaContact(points, ring, holes, 0)?.distanceM === 0
  );
}

export function rescueRoadEligible(road: RoadSegment) {
  return !isRoadCutOff(road) && roadCondition(road) === 'open' && !road.landslide;
}

/** Give a centreline a nonzero width for intersection tests only. Hazard extents and point buffers remain separate. */
export function roadExclusions(roads: readonly RoadSegment[]): HybridBarrier[] {
  const result: HybridBarrier[] = [];
  for (const road of roads) {
    if (rescueRoadEligible(road)) continue;
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1],
        b = road.points[i],
        dx = b.x - a.x,
        dy = b.y - a.y;
      const span = Math.hypot(dx, dy);
      if (!span) continue;
      const x = (-dy / span) * 0.01,
        y = (dx / span) * 0.01;
      result.push({
        ring: [
          { x: a.x + x, y: a.y + y },
          { x: b.x + x, y: b.y + y },
          { x: b.x - x, y: b.y - y },
          { x: a.x - x, y: a.y - y }
        ]
      });
    }
  }
  return result;
}
