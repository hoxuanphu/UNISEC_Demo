import {
  dispatchTeamId,
  type DispatchOrder,
  type DispatchPhase,
  type DispatchTarget,
  type ProjectedPoint,
  type RescueBase
} from '../../contracts/dispatch';
import { projectedPathLength } from '../../geo/pathGeometry';
import type { RoadSegment, ScenarioRoute } from '../../types/dear';
import type { HybridBarrier } from '../roads/hybridRoutePlan';
import { analyseRoadJourney } from '../roads/journeyAnalysis';
import { crossesExclusion, roadExclusions } from '../roads/rescueExclusions';
import { isRoadCutOff, routeStatus } from '../roads/roadConditions';
import { journeyRoadIds } from '../roads/roadSections';
import { nearestRoadAnchor } from '../roads/selectedRoadJourney';
import { isTerrainEdge, measurePolyline, validateDispatchSafety } from './rescueSafety';

const gap = (a: ProjectedPoint, b: ProjectedPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const allowed = (roads: RoadSegment[]) => roads.filter((road) => !isRoadCutOff(road));

/** A dispatch ends on an actual connected road. The remaining offset is never drawn as a path. */
export function planDispatch(
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  target: DispatchTarget,
  at: number
): DispatchOrder | null {
  const open = allowed(roads);
  const key = (p: ProjectedPoint) => `${p.x},${p.y}`;
  const options = bases
    .flatMap((base) => {
      const start = nearestRoadAnchor(open, base.projected, 300);
      if (!start) return [];
      const first = open.find((road) => road.id === start.roadId)!;
      const nodes = new Set([key(first.points[0]), key(first.points.at(-1)!)]),
        connected = new Set([first.id]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const road of open) {
          if (connected.has(road.id)) continue;
          if (nodes.has(key(road.points[0])) || nodes.has(key(road.points.at(-1)!))) {
            connected.add(road.id);
            nodes.add(key(road.points[0]));
            nodes.add(key(road.points.at(-1)!));
            changed = true;
          }
        }
      }
      // A cut can separate the nearest road from the base. Approach on the base's
      // connected component, then stop; the remaining offset stays unverified.
      const reachable = open.filter((road) => connected.has(road.id)),
        end = nearestRoadAnchor(reachable, target.point, 5000);
      if (!end) return [];
      const route = analyseRoadJourney(
        reachable,
        { origin: base.projected, source: base.id },
        { origin: end.point, source: target.id },
        true,
        600,
        'rescue-foot'
      ).route;
      if (!route) return [];
      const path = measurePolyline(route.points);
      return path ? [{ base, route, path, offset: end.distance }] : [];
    })
    .sort((a, b) => a.offset - b.offset || a.path.total - b.path.total);
  const best = options[0];
  if (!best) return null;
  return {
    schema: 1,
    id: crypto.randomUUID(),
    at,
    target,
    teamId: dispatchTeamId,
    baseId: best.base.id,
    points: best.path.points,
    roadIds: journeyRoadIds(roads, best.route.segs),
    gapM: gap(best.path.points.at(-1)!, target.point)
  };
}

/**
 * Pure occupancy rule: a team stays occupied through pending, accepted, contact, handover,
 * and recall until its return to base is explicitly confirmed (or the order was declined
 * before departure). Missing GPS or a blocked return route never confirms availability.
 */
export function isDispatchOccupied(order: DispatchOrder | null, returnConfirmed = false): boolean {
  if (!order || order.phase === 'declined') return false;
  if (!order.recalledAt) return true;
  return !returnConfirmed;
}

/**
 * Verify that the return corridor along an order remains passable: every road referenced
 * by the order is still present and not cut off, and no exclusion barrier cuts the polyline.
 */
export function isReturnRouteClear(
  order: DispatchOrder,
  roads: RoadSegment[],
  barriers: readonly HybridBarrier[] = []
): boolean {
  const vertices = order.approachPoints ? [...order.points, ...order.approachPoints.slice(1)] : order.points;
  if (barriers.length && crossesExclusion(vertices, barriers)) return false;
  if (order.terrainOnly) {
    return !crossesExclusion(vertices, roadExclusions(roads));
  }
  const openIds = new Set(allowed(roads).map((road) => road.id));
  return order.roadIds.every((id) => openIds.has(id));
}

/**
 * Apply a lifecycle phase transition with optimistic concurrency checks (`expectedOrderId`,
 * `expectedPhase`) and re-verification on accept/choice selection.
 */
export function applyDispatchPhase(
  latest: DispatchOrder | null,
  expectedOrderId: string | undefined,
  expectedPhase: DispatchPhase | undefined,
  nextPhase: DispatchPhase,
  now: number,
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  barriers: readonly HybridBarrier[] = [],
  options: { choiceId?: string; arrived?: boolean } = {}
): DispatchOrder | null {
  if (!latest || latest.id !== expectedOrderId || latest.recalledAt || latest.phase !== expectedPhase) return null;
  if (latest.phase === 'pending' && (nextPhase === 'declined' || nextPhase === 'accepted')) {
    const choice =
      nextPhase === 'declined' || !options.choiceId || options.choiceId === latest.id
        ? latest
        : latest.alternatives?.find((item) => item.id === options.choiceId);
    if (!choice) return null;
    return validateDispatchSafety(
      {
        ...choice,
        id: latest.id,
        target: latest.target,
        alternatives: undefined,
        choiceId: choice.id,
        phase: nextPhase,
        phaseAt: now,
        at: now
      },
      roads,
      bases,
      barriers
    );
  }
  if (latest.phase === 'accepted' && nextPhase === 'contact' && options.arrived) {
    return { ...latest, phase: nextPhase, phaseAt: now };
  }
  if (latest.phase === 'contact' && nextPhase === 'handover') {
    return { ...latest, phase: nextPhase, phaseAt: now };
  }
  return null;
}

/** Mark an active order as recalling when the expected order identity and phase still match. */
export function recallDispatchOrder(
  latest: DispatchOrder | null,
  expectedOrderId: string | undefined,
  expectedPhase: DispatchPhase | undefined,
  now: number
): DispatchOrder | null {
  if (!latest || latest.id !== expectedOrderId || latest.recalledAt || latest.phase !== expectedPhase) return null;
  return { ...latest, recalledAt: now };
}

/** The mapped-road leg cut into one section per road, each keeping that road's current condition. */
function dispatchRoadSections(order: DispatchOrder, roads: RoadSegment[]): RoadSegment[] {
  const used = roads.filter((road) => order.roadIds.includes(road.id));
  const runs: Array<{ road: RoadSegment; points: ProjectedPoint[] }> = [];
  let current: (typeof runs)[number] | null = null;
  for (let i = 1; i < order.points.length; i++) {
    if (isTerrainEdge(order, i)) {
      current = null;
      continue;
    }
    const a = order.points[i - 1],
      b = order.points[i];
    if (gap(a, b) < 1e-6) continue;
    const anchor = nearestRoadAnchor(used, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, 3);
    const road = used.find((item) => item.id === anchor?.roadId);
    if (!road) current = null;
    else if (current?.road.id === road.id) current.points.push(b);
    else {
      current = { road, points: [a, b] };
      runs.push(current);
    }
  }
  return runs.map(({ road, points }, index) => ({
    ...road,
    id: `dispatch-road:${order.id}:${index}`,
    sourceRoadId: road.id,
    len: projectedPathLength(points) / 1000,
    points
  }));
}

/**
 * Build a ScenarioRoute for an active dispatch order so 2D and 3D maps keep showing
 * both the mapped-road leg and terrain-following continuation while the team moves.
 */
export function dispatchOrderRoute(order: DispatchOrder, roads: RoadSegment[]): ScenarioRoute | null {
  const segs = order.terrainOnly ? [] : dispatchRoadSections(order, roads);
  const terrain = order.terrainOnly ? order.points : order.approachPoints;
  const approaches: NonNullable<ScenarioRoute['approaches']> = order.terrainLegs
    ? order.terrainLegs.map(({ from, to, ...metrics }) => ({
        side:
          from === 0
            ? to === order.points.length - 1
              ? 'terrain'
              : 'start'
            : to === order.points.length - 1
              ? 'end'
              : 'bridge',
        path: { ...metrics, points: order.points.slice(from, to + 1) }
      }))
    : terrain && terrain.length >= 2
      ? [
          {
            side: 'terrain',
            // Legacy v1 orders kept the path only; its grade and climb were not stored.
            path: { points: terrain, lengthM: projectedPathLength(terrain), maxGrade: 0, ascentM: 0, descentM: 0 }
          }
        ]
      : [];
  const points = [...order.points, ...(order.terrainOnly ? [] : (order.approachPoints ?? []))].filter(
    (point, i, all) => !i || gap(all[i - 1], point) >= 1e-6
  );
  if (points.length < 2 || (!segs.length && !approaches.length)) return null;
  return {
    id: `dispatch-route:${order.id}`,
    communityId: '',
    type: 'candidate',
    name: order.routeLabel ?? ['Tuyến đội cứu hộ 05', 'Rescue team 05 route'],
    points,
    segs,
    status: routeStatus({ status: 'open', segs }),
    committed: true,
    lengthKm: projectedPathLength(points) / 1000,
    ...(approaches.length ? { approaches } : {})
  };
}
