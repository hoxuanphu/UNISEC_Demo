import type { RoadSegment, RoutingAssumptions, ScenarioRoute } from '../../types/dear';
import { projectedPathLength } from '../../geo/pathGeometry';
import {
  findConditionAwarePath,
  findPreparedNetworkPath,
  findRescueFootPath,
  routingPolicy
} from './networkRouting';
import { routeStatus } from './roadConditions';
import { cutSectionId } from './roadSections';
export type JourneyPreference = 'distance' | 'conditions' | 'rescue-foot' | 'vehicle' | 'foot';
const vehicleRoutingSpeeds: RoutingAssumptions = {
  primary: [30, 45],
  secondary: [18, 28],
  track: [4, 6]
};
/** A resident journey also carries other unblocked routes, so the map can show them as choices. */
export type JourneyRoute = ScenarioRoute & { alternatives?: ScenarioRoute[] };
type Point = { x: number; y: number };
export type RoadAnchor = {
  point: Point;
  roadId: string;
  station: number;
  distance: number;
};
type Extent = { left: number; bottom: number; right: number; top: number };
/** Road points never change in place, so each path is measured once; null marks unusable points. */
const extents = new WeakMap<readonly Point[], Extent | null>();
function roadExtent(points: readonly Point[]): Extent | null {
  let extent = extents.get(points);
  if (extent !== undefined) return extent;
  extent = { left: Infinity, bottom: Infinity, right: -Infinity, top: -Infinity };
  for (const { x, y } of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      extent = null;
      break;
    }
    extent.left = Math.min(extent.left, x);
    extent.right = Math.max(extent.right, x);
    extent.bottom = Math.min(extent.bottom, y);
    extent.top = Math.max(extent.top, y);
  }
  extents.set(points, extent);
  return extent;
}

/** Nearest point on any road; the lower road ID wins between equally near roads. */
export function nearestRoadAnchor(roads: RoadSegment[], point: Point, maxDistance = 100): RoadAnchor | null {
  let best: RoadAnchor | null = null;
  for (const road of roads) {
    const extent = road.points.length < 2 ? null : roadExtent(road.points);
    if (!extent) continue;
    const away = Math.hypot(
      Math.max(extent.left - point.x, 0, point.x - extent.right),
      Math.max(extent.bottom - point.y, 0, point.y - extent.top)
    );
    if (away > (best?.distance ?? maxDistance)) continue;
    const earlier = best !== null && road.id.localeCompare(best.roadId) < 0;
    let station = 0;
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1],
        b = road.points[i],
        dx = b.x - a.x,
        dy = b.y - a.y,
        length = Math.hypot(dx, dy);
      if (!length) continue;
      const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (length * length))),
        p = t * length < 0.001 ? a : (1 - t) * length < 0.001 ? b : { x: a.x + t * dx, y: a.y + t * dy },
        distance = Math.hypot(point.x - p.x, point.y - p.y);
      if (!best || distance < best.distance || (earlier && best.roadId !== road.id && distance === best.distance))
        best = {
          point: p,
          roadId: road.id,
          station: station + (p === a ? 0 : p === b ? length : t * length),
          distance
        };
      station += length;
    }
  }
  return best && best.distance <= maxDistance ? best : null;
}
/** Split only selected roads. Existing surveyed endpoint topology stays unchanged. */
export function selectedRoadJourney(
  roads: RoadSegment[],
  start: RoadAnchor,
  end: RoadAnchor,
  avoidBlocked = false,
  preference: JourneyPreference = 'distance'
): JourneyRoute | null {
  if (
    !roads.some((r) => r.id === start.roadId) ||
    !roads.some((r) => r.id === end.roadId) ||
    Math.hypot(start.point.x - end.point.x, start.point.y - end.point.y) < 0.001
  )
    return null;
  const split = roads.flatMap((road) => {
    const marks = [start, end].filter((p) => p.roadId === road.id);
    if (!marks.length) return [road];
    const length = projectedPathLength(road.points);
    const cuts = [{ station: 0, point: road.points[0] }, ...marks, { station: length, point: road.points.at(-1)! }]
      .sort((a, b) => a.station - b.station)
      .filter((p, i, all) => !i || p.station - all[i - 1].station > 0.001);
    const stations = [0];
    for (let i = 1; i < road.points.length; i++)
      stations.push(
        stations[i - 1] + Math.hypot(road.points[i].x - road.points[i - 1].x, road.points[i].y - road.points[i - 1].y)
      );
    return cuts.slice(1).map((cut, i) => {
      const from = cuts[i],
        points = [
          from.point,
          ...road.points.filter((_, j) => stations[j] > from.station + 0.001 && stations[j] < cut.station - 0.001),
          cut.point
        ];
      return {
        ...road,
        id: cutSectionId(road.id, i),
        sourceRoadId: road.sourceRoadId ?? road.id,
        points,
        len: projectedPathLength(points) / 1000
      };
    });
  });
  // Distance tools keep the shortest path. Vehicle mode prioritises vehicle-class roads and
  // better conditions within detour tolerance; foot mode minimises risk/unverified sections.
  const shortest = findPreparedNetworkPath(split, start.point, end.point, !avoidBlocked, new Set(), 1);
  const length = (path: typeof shortest) =>
    path ? path.reduce((sum, step) => sum + projectedPathLength(step.road.points), 0) : Infinity;
  const findVehiclePath = () => {
    // Safety-first: strictly minimise landslide-risk road exposure first (no detour cap),
    // then unverified stretches, and compare vehicle travel time only among equally safe routes.
    return findPreparedNetworkPath(
      split,
      start.point,
      end.point,
      !avoidBlocked,
      new Set(),
      1,
      vehicleRoutingSpeeds,
      avoidBlocked
    );
  };
  const steps =
    preference === 'rescue-foot'
      ? findRescueFootPath(split, start.point, end.point)
      : preference === 'foot'
        ? avoidBlocked
          ? findRescueFootPath(split, start.point, end.point)
          : findConditionAwarePath(split, start.point, end.point, true)
        : preference === 'vehicle'
          ? findVehiclePath()
          : preference === 'conditions'
            ? findConditionAwarePath(split, start.point, end.point, !avoidBlocked)
            : shortest;
  if (!steps) return null;
  const id = `journey:${start.roadId}:${start.station}:${end.roadId}:${end.station}:${avoidBlocked}:${preference}`;
  const build = (path: NonNullable<typeof shortest>): ScenarioRoute => {
    const segs = path.map((s) => (s.reversed ? { ...s.road, points: [...s.road.points].reverse() } : s.road)),
      points = segs.flatMap((s, i) => (i ? s.points.slice(1) : s.points));
    return {
      // Identity follows the actual directed path, not its rank in the suggestions.
      id: `${id}:path:${path.map((step) => `${encodeURIComponent(step.road.id)}~${step.reversed ? 'r' : 'f'}`).join('/')}`,
      communityId: '',
      type: 'candidate',
      name: ['Tuyến đã chọn', 'Selected route'],
      points,
      segs,
      status: routeStatus({ status: 'open', segs }),
      lengthKm: projectedPathLength(points) / 1000
    };
  };
  if (preference === 'distance') return build(steps);
  // Other ways round: close each section of the advised route in turn. Keep unblocked paths that
  // share under 70% of their length with the advised route or each other, at most twice as long.
  const shared = (path: typeof steps, other: typeof steps) => {
    const ids = new Set(other.map((step) => step.road.id));
    return (
      path.reduce((sum, step) => sum + (ids.has(step.road.id) ? projectedPathLength(step.road.points) : 0), 0) /
      length(path)
    );
  };
  const others: Array<typeof steps> = [];
  for (const step of steps) {
    const path = findPreparedNetworkPath(
      split,
      start.point,
      end.point,
      false,
      new Set([step.road.id]),
      routingPolicy.uncertainCostMultiplier,
      preference === 'vehicle' ? vehicleRoutingSpeeds : undefined
    );
    if (!path || length(path) > length(steps) * 2 || [steps, ...others].some((known) => shared(path, known) >= 0.7))
      continue;
    others.push(path);
  }
  return {
    ...build(steps),
    alternatives: others
      .sort((a, b) => length(a) - length(b))
      .slice(0, 2)
      .map(build)
  };
}
