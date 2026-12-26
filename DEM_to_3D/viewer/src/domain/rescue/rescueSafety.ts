import {
  DISPATCH_PHASES,
  SIMULATION_RESCUE_THRESHOLDS,
  dispatchTeamId,
  type DispatchMode,
  type DispatchOrder,
  type DispatchPhase,
  type ProjectedPoint,
  type RescueBase
} from '../../contracts/dispatch';
import type { FootPath, RoadSegment } from '../../types/dear';
import type { HybridBarrier } from '../roads/hybridRoutePlan';
import { crossesExclusion, rescueRoadEligible, roadExclusions } from '../roads/rescueExclusions';
import { nearestRoadAnchor } from '../roads/selectedRoadJourney';

export type MeasuredPolyline = {
  points: ProjectedPoint[];
  stations: number[];
  total: number;
};

export type RescueSafetyOptions = {
  /** Simulation-only DEM slope threshold (degrees). Defaults to 30°. */
  maxSafeSlopeDeg?: number;
};

const gap = (a: ProjectedPoint, b: ProjectedPoint) => Math.hypot(a.x - b.x, a.y - b.y);

/** Pure metric polyline measurement independent of simulation feeds. */
export function measurePolyline(pointsInput: readonly ProjectedPoint[]): MeasuredPolyline | null {
  if (pointsInput.length < 2 || pointsInput.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  const points = pointsInput
    .filter((p, i, all) => !i || Math.hypot(p.x - all[i - 1].x, p.y - all[i - 1].y) > 0.00001)
    .map((p) => ({ ...p }));
  const stations = [0];
  for (let i = 1; i < points.length; i++) {
    stations.push(stations[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  }
  const total = stations.at(-1)!;
  return total >= 5 ? { points, stations, total } : null;
}

export function isTerrainEdge(order: DispatchOrder, edgeIndex: number): boolean {
  return order.terrainLegs?.some((leg) => leg.from < edgeIndex && edgeIndex <= leg.to) ?? Boolean(order.terrainOnly);
}

export function isRescueOptionSafe(input: {
  mode: DispatchMode;
  excluded: boolean;
  roadRiskM: number;
  terrainHazardM: number;
  roadUncertainM: number;
  terrainLengthM: number;
  validPaths: readonly FootPath[];
  maxSafeSlopeDeg?: number;
}): boolean {
  const slopeLimit = input.maxSafeSlopeDeg ?? SIMULATION_RESCUE_THRESHOLDS.maxSafeDemSlopeDeg;
  return (
    !input.excluded &&
    input.roadRiskM === 0 &&
    input.terrainHazardM === 0 &&
    input.roadUncertainM === 0 &&
    input.validPaths.every((path) => path.hazardLengthM === 0 && (path.maxSlopeDeg ?? Infinity) <= slopeLimit) &&
    !(input.mode === 'vehicle' && input.terrainLengthM > 0)
  );
}

/**
 * Stored v1 orders are rechecked against current road assessments, assembly points,
 * and exclusion barriers before any movement resumes. Legacy orders lacking terrain
 * provenance are rejected so an operator must replan with verified evidence.
 */
export function validateDispatchSafety(
  raw: unknown,
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  barriers: readonly HybridBarrier[] = [],
  options: RescueSafetyOptions = {}
): DispatchOrder | null {
  const maxSafeSlopeDeg = options.maxSafeSlopeDeg ?? SIMULATION_RESCUE_THRESHOLDS.maxSafeDemSlopeDeg;
  const o = raw as DispatchOrder;
  if (
    !o ||
    o.schema !== 1 ||
    (o.phase !== undefined && !DISPATCH_PHASES.includes(o.phase as DispatchPhase)) ||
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
  ) {
    return null;
  }
  const base = bases.find((candidate) => candidate.id === o.baseId);
  if (!base || gap(base.projected, o.points[0]) > 300) return null;
  const path = measurePolyline(o.points);
  if (
    !path ||
    path.points.length !== o.points.length ||
    crossesExclusion(o.points, barriers) ||
    crossesExclusion(o.points, roadExclusions(roads))
  ) {
    return null;
  }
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
    ) {
      return null;
    }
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
        leg.maxSlopeDeg! > maxSafeSlopeDeg
      ) {
        return null;
      }
      last = leg.to;
    }
  }
  const open = roads.filter((r) => o.roadIds.includes(r.id) && rescueRoadEligible(r));
  if (o.roadIds.some((id) => !open.some((r) => r.id === id))) return null;
  let roadEdges = 0;
  for (let i = 1; i < o.points.length; i++) {
    if (isTerrainEdge(o, i)) continue;
    roadEdges++;
    const a = o.points[i - 1],
      b = o.points[i];
    const steps = Math.max(2, Math.ceil(gap(a, b) / 10));
    if (steps > 10000) return null;
    for (let j = 0; j <= steps; j++) {
      if (!nearestRoadAnchor(open, { x: a.x + ((b.x - a.x) * j) / steps, y: a.y + ((b.y - a.y) * j) / steps }, 2)) {
        return null;
      }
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
      ) {
        continue;
      }
      const candidate = validateDispatchSafety(item, roads, bases, barriers, options);
      if (!candidate || candidate.target.id !== o.target.id || gap(candidate.target.point, o.target.point) > 0.01) {
        continue;
      }
      seen.add(candidate.id);
      alternatives.push(candidate);
    }
    return { ...o, alternatives };
  }
  return o;
}

export const restoreDispatch = validateDispatchSafety;
