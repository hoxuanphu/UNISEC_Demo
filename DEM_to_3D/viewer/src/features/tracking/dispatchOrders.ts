import { crossesExclusion, rescueRoadEligible, roadExclusions } from '../../domain/roads/rescueExclusions';
import type { HybridBarrier } from '../../domain/roads/hybridRoutePlan';
import type { FootPath } from '../../types/dear';
import { analyseRoadJourney } from '../../domain/roads/journeyAnalysis';
import { nearestRoadAnchor } from '../../domain/roads/selectedRoadJourney';
import { isRoadCutOff, routeStatus } from '../../domain/roads/roadConditions';
import { journeyRoadIds } from '../../domain/roads/roadSections';
import { measure, deviceSpeeds, deviceTimeLapse, type DevicePosition } from './deviceFeed';
import { walkMetresPerSecond } from '../../domain/roads/travelSpeed';
import { projectedPathLength } from '../../geo/pathGeometry';
import { simulationPoint } from '../routes/routeSimulation';
import type { RoadSegment, ScenarioRoute } from '../../types/dear';
import type { RescueBase } from './rescueBase';
type Point = { x: number; y: number };
export type DispatchTarget = { id: string; name: [string, string]; point: Point };
export type DispatchOrder = {
  schema: 1;
  id: string;
  at: number;
  target: DispatchTarget;
  teamId: string;
  baseId: string;
  points: Point[];
  roadIds: string[];
  gapM: number;
  /** Optional terrain-following continuation path after the mapped road ends. */
  approachPoints?: Point[];
  /** True when no connected road exists and `points` is a terrain-following path. */
  terrainOnly?: boolean;
  /** Inclusive indices into the single ordered polyline, including interior terrain bridges. */
  terrainLegs?: Array<Omit<FootPath, 'points'> & { from: number; to: number }>;
  mode?: 'foot' | 'vehicle';
  phase?: 'pending' | 'accepted' | 'declined' | 'contact' | 'handover';
  phaseAt?: number;
  /** Only the pending order carries routes for the same incident target. */
  alternatives?: DispatchOrder[];
  choiceId?: string;
  /** Display name of the chosen rescue approach option. */
  routeLabel?: [string, string];
  recalledAt?: number;
};
export const dispatchTeamId = 'CH-05';
const gap = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const allowed = (roads: RoadSegment[]) => roads.filter((road) => !isRoadCutOff(road));

/** A dispatch ends on an actual connected road. The remaining offset is never drawn as a path. */
export function planDispatch(
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  target: DispatchTarget,
  at: number
): DispatchOrder | null {
  const open = allowed(roads);
  const key = (p: Point) => `${p.x},${p.y}`;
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
      const path = measure(route);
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
/** Stored routes are rechecked against the current road assessment before any movement resumes. */
export function restoreDispatch(
  raw: unknown,
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  barriers: readonly HybridBarrier[] = []
): DispatchOrder | null {
  const o = raw as DispatchOrder;
  if (
    !o ||
    o.schema !== 1 ||
    (o.phase !== undefined && !['pending', 'accepted', 'declined', 'contact', 'handover'].includes(o.phase)) ||
    (o.phaseAt !== undefined && !Number.isFinite(o.phaseAt)) ||
    o.teamId !== dispatchTeamId ||
    typeof o.id !== 'string' ||
    !Number.isFinite(o.at) ||
    o.at < 0 ||
    !o.target ||
    typeof o.target.id !== 'string' ||
    !Array.isArray(o.target.name) ||
    o.target.name.length !== 2 ||
    !o.target.name.every((s) => typeof s === 'string' && s.length <= 200) ||
    !Number.isFinite(o.target.point?.x) ||
    !Number.isFinite(o.target.point?.y) ||
    !Number.isFinite(o.gapM) ||
    o.gapM < 0 ||
    !Array.isArray(o.points) ||
    o.points.length < 2 ||
    o.points.length > 10000 ||
    !o.points.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)) ||
    (o.recalledAt !== undefined && (!Number.isFinite(o.recalledAt) || o.recalledAt < o.at)) ||
    !Array.isArray(o.roadIds) ||
    (!o.terrainOnly && !o.roadIds.length) ||
    !o.roadIds.every((id) => typeof id === 'string') ||
    (o.approachPoints !== undefined &&
      (!Array.isArray(o.approachPoints) ||
        o.approachPoints.length < 2 ||
        o.approachPoints.length > 10000 ||
        !o.approachPoints.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y)))) ||
    (o.routeLabel !== undefined &&
      (!Array.isArray(o.routeLabel) ||
        o.routeLabel.length !== 2 ||
        !o.routeLabel.every((s) => typeof s === 'string' && s.length <= 200)))
  )
    return null;
  const base = bases.find((base) => base.id === o.baseId);
  if (!base || gap(base.projected, o.points[0]) > 300) return null;
  const path = measure(o);
  if (
    !path ||
    path.points.length !== o.points.length ||
    crossesExclusion(o.points, barriers) ||
    crossesExclusion(o.points, roadExclusions(roads))
  )
    return null;
  // Old hybrid orders did not retain the original terrain sequence or its risk metrics.
  if (o.approachPoints || (o.terrainOnly && !o.terrainLegs)) return null;
  if (o.terrainLegs !== undefined) {
    if (
      !Array.isArray(o.terrainLegs) ||
      o.terrainLegs.length >= o.points.length ||
      !['foot', 'vehicle'].includes(o.mode ?? '') ||
      gap(base.projected, o.points[0]) > 0.01 ||
      gap(o.points.at(-1)!, o.target.point) > 0.01 ||
      o.gapM !== 0
    )
      return null;
    let last = 0;
    for (const leg of o.terrainLegs) {
      if (
        !leg ||
        o.mode !== 'foot' ||
        !Number.isInteger(leg.from) ||
        !Number.isInteger(leg.to) ||
        leg.from < last ||
        leg.to <= leg.from ||
        leg.to >= o.points.length ||
        leg.hazardLengthM !== 0 ||
        ![leg.lengthM, leg.maxGrade, leg.ascentM, leg.descentM, leg.maxSlopeDeg].every(
          (v) => Number.isFinite(v) && v! >= 0
        ) ||
        leg.maxSlopeDeg! > 30
      )
        return null;
      last = leg.to;
    }
  }
  const open = roads.filter((r) => o.roadIds.includes(r.id) && rescueRoadEligible(r));
  if (o.roadIds.some((id) => !open.some((r) => r.id === id))) return null;
  let roadEdges = 0;
  for (let i = 1; i < o.points.length; i++) {
    if (terrainEdge(o, i)) continue;
    roadEdges++;
    const a = o.points[i - 1],
      b = o.points[i];
    const steps = Math.max(2, Math.ceil(gap(a, b) / 10));
    if (steps > 10000) return null;
    for (let j = 0; j <= steps; j++) {
      if (!nearestRoadAnchor(open, { x: a.x + ((b.x - a.x) * j) / steps, y: a.y + ((b.y - a.y) * j) / steps }, 2))
        return null;
    }
  }
  if (Boolean(o.terrainOnly) !== (roadEdges === 0)) return null;
  if (o.alternatives !== undefined) {
    if (o.phase !== 'pending' || !Array.isArray(o.alternatives) || o.alternatives.length > 3) return null;
    const seen = new Set([o.id]);
    const alternatives: DispatchOrder[] = [];
    for (const item of o.alternatives) {
      if (
        !item ||
        item.alternatives !== undefined ||
        item.phase !== undefined ||
        item.recalledAt !== undefined ||
        seen.has(item.id) ||
        !item.terrainLegs
      )
        continue;
      const candidate = restoreDispatch(item, roads, bases, barriers);
      if (!candidate || candidate.target.id !== o.target.id || gap(candidate.target.point, o.target.point) > 0.01)
        continue;
      seen.add(candidate.id);
      alternatives.push(candidate);
    }
    return { ...o, alternatives };
  }
  return o;
}
function terrainEdge(order: DispatchOrder, i: number) {
  return order.terrainLegs?.some((leg) => leg.from < i && i <= leg.to) ?? Boolean(order.terrainOnly);
}
/** Signals continue while the team holds at the approach. Arrival does not certify evacuation. */
export function dispatchPosition(order: DispatchOrder, roads: RoadSegment[], now: number): DevicePosition | null {
  if (order.phase === 'declined') return null;
  const vertices = order.approachPoints ? [...order.points, ...order.approachPoints.slice(1)] : order.points;
  const path = measure({ points: vertices });
  if (!path || path.points.length !== vertices.length) return null;
  const onFoot = (i: number) => i >= order.points.length || terrainEdge(order, i);
  const durations = path.stations.map((at, i) =>
    i
      ? (at - path.stations[i - 1]) /
        ((onFoot(i) || order.mode === 'foot' ? walkMetresPerSecond : deviceSpeeds.rescue) * deviceTimeLapse)
      : 0
  );
  const totalDurationS = durations.reduce((n, t) => n + t, 0);
  const elapsedS = order.phase === 'pending' ? 0 : Math.max(0, ((order.recalledAt ?? now) - order.at) / 1000 - 2);
  const outboundS = Math.min(totalDurationS, elapsedS);
  const effectiveS = order.recalledAt
    ? Math.max(0, outboundS - Math.max(0, (now - order.recalledAt) / 1000))
    : outboundS;
  let remainingS = effectiveS,
    edge = 1;
  while (edge < durations.length - 1 && remainingS > durations[edge]) {
    remainingS -= durations[edge++];
  }
  const onTerrain = onFoot(edge);
  const stationM =
    effectiveS >= totalDurationS
      ? path.total
      : path.stations[edge - 1] +
        (path.stations[edge] - path.stations[edge - 1]) * Math.min(1, remainingS / durations[edge]);
  const point = simulationPoint(path, stationM);
  const approachPath = order.approachPoints || order.terrainLegs?.length;
  const road =
    !order.terrainOnly && !onTerrain
      ? (() => {
          const anchor = nearestRoadAnchor(
            allowed(roads).filter((item) => order.roadIds.includes(item.id)),
            point,
            3
          );
          return roads.find((item) => item.id === anchor?.roadId);
        })()
      : roads.find((item) => item.id === order.roadIds.at(-1));
  if (!order.terrainOnly && !onTerrain && !road) return null;

  const arrivedAtTarget = !order.recalledAt && effectiveS >= totalDurationS;
  const totalM = path.total;
  const remainingM = order.recalledAt ? Math.max(0, stationM) : Math.max(0, totalM - stationM);
  const terrainLabel: [string, string] = order.routeLabel
    ? [`Men theo địa hình (${order.routeLabel[0]})`, `Terrain path (${order.routeLabel[1]})`]
    : ['Đoạn men theo địa hình', 'Terrain path'];
  return {
    id: dispatchTeamId,
    role: 'rescue',
    name: ['Đội cứu hộ 05', 'Rescue team 05'],
    point,
    stationM,
    updatedAt: Math.floor(now / 1000) * 1000,
    state: order.recalledAt
      ? stationM > 0
        ? 'moving'
        : 'arrived'
      : order.phase === 'pending' || now - order.at < 2000
        ? 'dispatching'
        : !arrivedAtTarget
          ? 'responding'
          : order.phase === 'accepted' ||
              (!approachPath && !order.terrainOnly && (order.target.id.startsWith('household:') || order.gapM > 30))
            ? 'waiting'
            : 'assisting',
    approachGapM: approachPath || order.terrainOnly ? 0 : order.gapM,
    roadId: onTerrain ? 'terrain' : (road?.id ?? 'terrain'),
    roadName: onTerrain ? terrainLabel : (road?.name ?? terrainLabel),
    roadStatus: onTerrain ? 'open' : (road?.status ?? 'open'),
    baseId: order.baseId,
    targetId: order.recalledAt ? undefined : order.target.id,
    targetName: order.target.name,
    missionId: 'dispatch:' + order.id,
    awaitingConfirmation: order.phase === 'pending' && !order.recalledAt,
    source: 'scenario',
    ...(order.routeLabel ? { routeLabel: order.routeLabel } : {}),
    remainingM,
    onTerrain
  };
}

/** The team takes no new order until it has been recalled and is back at its assembly point. */
export function dispatchBusy(order: DispatchOrder | null, roads: RoadSegment[], now: number): boolean {
  if (!order || order.phase === 'declined') return false;
  if (!order.recalledAt) return true;
  // An unknown position (e.g. its road was cut mid-recall) is not proof the team is back.
  return dispatchPosition(order, roads, now)?.state !== 'arrived';
}

/** The mapped-road leg cut into one section per road, each keeping that road's current condition. */
function dispatchRoadSections(order: DispatchOrder, roads: RoadSegment[]): RoadSegment[] {
  const used = roads.filter((road) => order.roadIds.includes(road.id));
  const runs: Array<{ road: RoadSegment; points: Point[] }> = [];
  let current: (typeof runs)[number] | null = null;
  for (let i = 1; i < order.points.length; i++) {
    if (terrainEdge(order, i)) {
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

/** Build a ScenarioRoute for an active dispatch order so 2D and 3D maps keep showing
 * both the mapped-road leg and terrain-following continuation while the team moves. */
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
            // The order keeps the path only; its grade and climb are not stored.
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
