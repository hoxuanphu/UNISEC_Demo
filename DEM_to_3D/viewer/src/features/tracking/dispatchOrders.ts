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
  bases: readonly RescueBase[]
): DispatchOrder | null {
  const o = raw as DispatchOrder;
  if (
    !o ||
    o.schema !== 1 ||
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
  if (o.terrainOnly) return o;
  const open = allowed(roads).filter((road) => o.roadIds.includes(road.id));
  if (o.points.some((point) => !nearestRoadAnchor(open, point, 2))) return null;
  for (let i = 1; i < o.points.length; i++) {
    const a = o.points[i - 1],
      b = o.points[i],
      steps = Math.ceil(gap(a, b) / 50);
    for (let j = 1; j < steps; j++)
      if (!nearestRoadAnchor(open, { x: a.x + ((b.x - a.x) * j) / steps, y: a.y + ((b.y - a.y) * j) / steps }, 3))
        return null;
  }
  return o;
}
/** Signals continue while the team holds at the approach. Arrival does not certify evacuation. */
export function dispatchPosition(order: DispatchOrder, roads: RoadSegment[], now: number): DevicePosition | null {
  const path = measure({ points: order.points });
  if (!path) return null;
  const approachPath = order.approachPoints ? measure({ points: order.approachPoints }) : null;
  const speed = order.terrainOnly ? walkMetresPerSecond : deviceSpeeds.rescue;
  const roadDurationS = path.total / (speed * deviceTimeLapse);
  const footDurationS = approachPath ? approachPath.total / (walkMetresPerSecond * deviceTimeLapse) : 0;
  const totalDurationS = roadDurationS + footDurationS;
  const elapsedS = Math.max(0, ((order.recalledAt ?? now) - order.at) / 1000 - 2);
  const outboundS = Math.min(totalDurationS, elapsedS);
  const effectiveS = order.recalledAt
    ? Math.max(0, outboundS - Math.max(0, (now - order.recalledAt) / 1000))
    : outboundS;

  let point: Point;
  let stationM: number;
  let onTerrain = Boolean(order.terrainOnly);
  if (approachPath && effectiveS > roadDurationS) {
    onTerrain = true;
    const footM = Math.min(approachPath.total, (effectiveS - roadDurationS) * walkMetresPerSecond * deviceTimeLapse);
    point = simulationPoint(approachPath, footM);
    stationM = path.total + footM;
  } else {
    stationM = Math.min(path.total, effectiveS * speed * deviceTimeLapse);
    point = simulationPoint(path, stationM);
  }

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
  const terrainLabel: [string, string] = order.routeLabel ?? ['Đoạn men theo địa hình', 'Terrain path'];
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
      : now - order.at < 2000
        ? 'dispatching'
        : !arrivedAtTarget
          ? 'responding'
          : !approachPath && !order.terrainOnly && (order.target.id.startsWith('household:') || order.gapM > 30)
            ? 'waiting'
            : 'assisting',
    approachGapM: approachPath || order.terrainOnly ? 0 : order.gapM,
    roadId: road?.id ?? 'terrain',
    roadName: onTerrain ? terrainLabel : (road?.name ?? terrainLabel),
    roadStatus: onTerrain ? 'open' : (road?.status ?? 'open'),
    baseId: order.baseId,
    targetId: order.recalledAt ? undefined : order.target.id,
    targetName: order.target.name,
    missionId: 'dispatch:' + order.id,
    source: 'scenario'
  };
}

/** The team takes no new order until it has been recalled and is back at its assembly point. */
export function dispatchBusy(order: DispatchOrder | null, roads: RoadSegment[], now: number): boolean {
  if (!order) return false;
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
  const approaches: NonNullable<ScenarioRoute['approaches']> =
    terrain && terrain.length >= 2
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
