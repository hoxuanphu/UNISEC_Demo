import type { ProjectedPoint } from '../../geo/projection';
import type { RoadSegment } from '../../types/dear';
import { roadCondition } from '../../domain/roads/roadConditions';

/** Two surveys of one road lie within a few metres of each other; separate roads do not for long. */
const TOLERANCE_M = 25;
const STEP_M = 20;
/** The sections may start a little beyond the end of the other survey. */
const SHARED = 0.9;

function distanceTo(p: ProjectedPoint, a: ProjectedPoint, b: ProjectedPoint): number {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function sampled(points: ProjectedPoint[]): ProjectedPoint[] {
  return points.flatMap((point, i) => {
    if (!i) return [point];
    const from = points[i - 1],
      steps = Math.max(1, Math.ceil(Math.hypot(point.x - from.x, point.y - from.y) / STEP_M));
    return Array.from({ length: steps }, (_, step) => ({
      x: from.x + ((point.x - from.x) * (step + 1)) / steps,
      y: from.y + ((point.y - from.y) * (step + 1)) / steps
    }));
  });
}

function follows(road: RoadSegment, others: RoadSegment[]): boolean {
  const points = sampled(road.points),
    allowed = points.length * (1 - SHARED);
  let apart = 0;
  for (const point of points) {
    const close = others.some((other) =>
      other.points.some((end, i) => i > 0 && distanceTo(point, other.points[i - 1], end) <= TOLERANCE_M)
    );
    if (!close && ++apart > allowed) return false;
  }
  return points.length > 1;
}

let last: { roads: RoadSegment[]; context: RoadSegment[]; ids: Set<string> } | undefined;
const same = (a: RoadSegment[], b: RoadSegment[]) => a.length === b.length && a.every((road, i) => road === b[i]);

/** The incident network and the commune network both describe some roads. Drawing both puts a
 * second line a few pixels beside the first, so the commune copy yields where it adds nothing:
 * a section with a recorded condition of its own is always drawn. */
export function duplicateRoadIds(roads: RoadSegment[], context: RoadSegment[]): Set<string> {
  if (last && last.context === context && same(last.roads, roads)) return last.ids;
  const ids = new Set(
    context
      .filter((road) => roadCondition(road) === 'open' && road.points.length > 1 && follows(road, roads))
      .map((road) => road.id)
  );
  last = { roads, context, ids };
  return ids;
}
