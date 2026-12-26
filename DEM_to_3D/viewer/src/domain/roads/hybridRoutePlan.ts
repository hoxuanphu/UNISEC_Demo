import type { RoadSegment, ScenarioRoute } from '../../types/dear';
import { SIMULATION_RESCUE_THRESHOLDS } from '../../contracts/dispatch';
import { withinArea } from '../../geo/areaGeometry';
import { projectedPathLength } from '../../geo/pathGeometry';
import { JOURNEY_ACCESS_LIMIT_M, type JourneySelection } from './journeyAnalysis';
import { roadCondition } from './roadConditions';
import { cutSectionId, isCutSection, uncutRoadId } from './roadSections';
import { nearestRoadAnchor, selectedRoadJourney, type JourneyPreference, type RoadAnchor } from './selectedRoadJourney';

type Point = { x: number; y: number };

export type TravelMode = 'vehicle' | 'foot';

export type HybridBarrier = { ring: Point[]; holes?: Point[][] };

export type ReportedLandslidePoint = { x: number; y: number; radiusM?: number };

/** Simulation-only exclusion buffer around reported landslide coordinates. */
export const REPORTED_LANDSLIDE_BUFFER_M = SIMULATION_RESCUE_THRESHOLDS.reportedLandslideBufferM;

/** Create octagonal exclusion barriers around reported landslide point coordinates. */
export function landslidePointBarriers(
  points: readonly ReportedLandslidePoint[],
  defaultRadiusM = REPORTED_LANDSLIDE_BUFFER_M
): HybridBarrier[] {
  return points.map((p) => {
    // The apothem, not the distance to each vertex, must cover the full buffer.
    const r = (p.radiusM && p.radiusM > 0 ? p.radiusM : defaultRadiusM) / Math.cos(Math.PI / 8);
    const ring: Point[] = [];
    for (let i = 0; i < 8; i++) {
      const angle = (i * Math.PI) / 4;
      ring.push({ x: p.x + Math.cos(angle) * r, y: p.y + Math.sin(angle) * r });
    }
    return { ring };
  });
}

/**
 * Mark road segments passing within the safety buffer of any reported landslide coordinate
 * as blocked so safety-first routing routes around them instead of crossing reported slides.
 */
export function applyLandslidePointsToRoads(
  roads: RoadSegment[],
  points: readonly ReportedLandslidePoint[],
  defaultRadiusM = REPORTED_LANDSLIDE_BUFFER_M
): RoadSegment[] {
  if (!points.length) return roads;
  return roads.map((road) => {
    if (road.status === 'blocked' || road.points.length < 2) return road;
    for (const lp of points) {
      const r = lp.radiusM && lp.radiusM > 0 ? lp.radiusM : defaultRadiusM;
      const hit = nearestRoadAnchor([road], lp, r);
      if (hit) {
        return { ...road, status: 'blocked', landslide: 'closure' };
      }
    }
    return road;
  });
}

function routeHazardExposure(route: ScenarioRoute): { riskM: number; uncertainM: number } {
  let riskM = 0;
  let uncertainM = 0;
  for (const seg of route.segs) {
    const cond = roadCondition(seg);
    const len = projectedPathLength(seg.points);
    if (cond === 'risk' || cond === 'blocked') riskM += len;
    else if (cond === 'uncertain') uncertainM += len;
  }
  return { riskM, uncertainM };
}

export type TerrainGap = {
  from: Point;
  to: Point;
  kind: 'approach-start' | 'bridge' | 'approach-end' | 'direct';
};

export type HybridLegPiece = { kind: 'road'; route: ScenarioRoute } | { kind: 'terrain'; gap: TerrainGap };

export type HybridLegPlan = {
  legIndex: number;
  pieces: HybridLegPiece[];
  directFallback?: TerrainGap;
};

export type HybridJourneyPlan = {
  kind: 'incomplete' | 'same-location' | 'ready';
  legs: HybridLegPlan[];
  alternatives: ScenarioRoute[];
  terrainCoveredStops: number[];
};

const ROAD_COST_WEIGHT = 0.5;
const TERRAIN_COST_WEIGHT = 1;
const COMPONENT_SAMPLE_STEP_M = 60;
const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const pointKey = (p: Point) => `${p.x},${p.y}`;
const isNamedPlace = (source: string) => /^(local|site|community):/.test(source);

export function normalizeTravelMode(preference: JourneyPreference): TravelMode {
  return preference === 'foot' || preference === 'rescue-foot' ? 'foot' : 'vehicle';
}

function outsideBarriers(point: Point, barriers: readonly HybridBarrier[]): boolean {
  return !barriers.some(
    (b) => b.ring.length >= 3 && withinArea(point, b.ring) && !b.holes?.some((h) => withinArea(point, h))
  );
}

/** Step along a polyline away from an end that lies inside a barrier polygon. */
function safeRoadEndpoint(points: readonly Point[], fromEnd: boolean, barriers: readonly HybridBarrier[]): Point {
  if (!points.length) return { x: 0, y: 0 };
  const target = fromEnd ? points.at(-1)! : points[0];
  if (!barriers.length || outsideBarriers(target, barriers)) return target;
  const ordered = fromEnd ? [...points].reverse() : points;
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1],
      b = ordered[i];
    const n = Math.max(1, Math.ceil(dist(a, b) / 10));
    for (let j = 1; j <= n; j++) {
      const p = { x: a.x + ((b.x - a.x) * j) / n, y: a.y + ((b.y - a.y) * j) / n };
      if (outsideBarriers(p, barriers)) return p;
    }
  }
  return target;
}

function splitAtAnchor(roads: readonly RoadSegment[], anchor: RoadAnchor): RoadSegment[] {
  return roads.flatMap((road) => {
    if (road.id !== anchor.roadId) return [road];
    const length = projectedPathLength(road.points);
    const cuts = [{ station: 0, point: road.points[0] }, anchor, { station: length, point: road.points.at(-1)! }]
      .sort((a, b) => a.station - b.station)
      .filter((p, i, all) => !i || p.station - all[i - 1].station > 0.001);
    const stations = [0];
    for (let i = 1; i < road.points.length; i++)
      stations.push(stations[i - 1] + dist(road.points[i - 1], road.points[i]));
    return cuts.slice(1).map((cut, i) => {
      const from = cuts[i];
      const points = [
        from.point,
        ...road.points.filter((_, j) => stations[j] > from.station + 0.001 && stations[j] < cut.station - 0.001),
        cut.point
      ];
      const sourceRoadId = road.sourceRoadId ?? (isCutSection(road.id) ? uncutRoadId(road.id) : road.id);
      return {
        ...road,
        id: cutSectionId(road.id, i),
        sourceRoadId,
        points,
        len: projectedPathLength(points) / 1000
      };
    });
  });
}

/** Find all road segments reachable from an anchor on the eligible road graph without crossing closures. */
function reachableComponent(eligibleRoads: readonly RoadSegment[], anchor: RoadAnchor): RoadSegment[] {
  const split = splitAtAnchor(eligibleRoads, anchor);
  const adjacency = new Map<string, RoadSegment[]>();
  for (const road of split) {
    if (road.points.length < 2) continue;
    const a = pointKey(road.points[0]),
      b = pointKey(road.points.at(-1)!);
    (adjacency.get(a) ?? (adjacency.set(a, []), adjacency.get(a)!)).push(road);
    (adjacency.get(b) ?? (adjacency.set(b, []), adjacency.get(b)!)).push(road);
  }
  const startKey = pointKey(anchor.point);
  const visitedNodes = new Set<string>([startKey]);
  const visitedRoadIds = new Set<string>();
  const component: RoadSegment[] = [];
  const queue = [startKey];
  while (queue.length) {
    const current = queue.shift()!;
    for (const road of adjacency.get(current) ?? []) {
      if (!visitedRoadIds.has(road.id)) {
        visitedRoadIds.add(road.id);
        component.push(road);
      }
      const a = pointKey(road.points[0]),
        b = pointKey(road.points.at(-1)!);
      const next = current === a ? b : a;
      if (!visitedNodes.has(next)) {
        visitedNodes.add(next);
        queue.push(next);
      }
    }
  }
  return component;
}

type SampledRoadPoint = { point: Point; anchor: RoadAnchor };

function sampleComponentPoints(
  componentRoads: readonly RoadSegment[],
  eligibleRoads: RoadSegment[],
  anchor: RoadAnchor,
  barriers: readonly HybridBarrier[]
): SampledRoadPoint[] {
  const candidates: Point[] = [];
  const seen = new Set<string>();
  const push = (p: Point) => {
    if (barriers.length && !outsideBarriers(p, barriers)) return;
    const key = `${Math.round(p.x)}:${Math.round(p.y)}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(p);
  };
  push(anchor.point);
  for (const road of componentRoads) {
    for (let i = 0; i < road.points.length; i++) {
      push(road.points[i]);
      if (i > 0) {
        const a = road.points[i - 1],
          b = road.points[i],
          len = dist(a, b);
        const steps = Math.floor(len / COMPONENT_SAMPLE_STEP_M);
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        }
      }
    }
  }
  const result: SampledRoadPoint[] = [];
  for (const p of candidates) {
    const resolved = nearestRoadAnchor(eligibleRoads, p, 2);
    if (resolved) result.push({ point: resolved.point, anchor: resolved });
  }
  return result;
}

function closestSampleToPoint(samples: readonly SampledRoadPoint[], target: Point): SampledRoadPoint | null {
  let best: SampledRoadPoint | null = null;
  let bestDist = Infinity;
  for (const item of samples) {
    const d = dist(item.point, target);
    if (d < bestDist) {
      bestDist = d;
      best = item;
    }
  }
  return best;
}

function closestPairBetween(
  samplesA: readonly SampledRoadPoint[],
  samplesB: readonly SampledRoadPoint[]
): { a: SampledRoadPoint; b: SampledRoadPoint; distance: number } | null {
  if (!samplesA.length || !samplesB.length) return null;
  let best: { a: SampledRoadPoint; b: SampledRoadPoint; distance: number } | null = null;
  for (const a of samplesA) {
    for (const b of samplesB) {
      const d = dist(a.point, b.point);
      if (!best || d < best.distance) best = { a, b, distance: d };
    }
  }
  return best;
}

function resolveAnchor(
  roads: RoadSegment[],
  selection: JourneySelection,
  avoidBlocked: boolean,
  accessLimitM: number
): RoadAnchor | null {
  const scope = selection.roadIds ? new Set(selection.roadIds) : null;
  const sourceRoads = scope ? roads.filter((road) => scope.has(road.id)) : roads;
  const eligible = avoidBlocked ? sourceRoads.filter((road) => road.status !== 'blocked') : sourceRoads;
  return nearestRoadAnchor(eligible, selection.roadOrigin ?? selection.origin, selection.roadOrigin ? 1 : accessLimitM);
}

/**
 * Plan a multi-stop route that prioritises intact (unblocked) existing roads first,
 * and automatically inserts terrain-following gaps to reach off-road endpoints or
 * bridge cut/disconnected road segments.
 */
export function planHybridJourney(
  rawRoads: RoadSegment[],
  selections: ReadonlyArray<JourneySelection | null>,
  mode: TravelMode,
  avoidBlocked: boolean,
  barriers: readonly HybridBarrier[],
  accessLimitM = JOURNEY_ACCESS_LIMIT_M,
  offRoadThresholdM = 35,
  reportedLandslides: readonly ReportedLandslidePoint[] = []
): HybridJourneyPlan {
  if (selections.length < 2 || selections.some((item) => !item)) {
    return { kind: 'incomplete', legs: [], alternatives: [], terrainCoveredStops: [] };
  }
  const roads = avoidBlocked ? applyLandslidePointsToRoads(rawRoads, reportedLandslides) : rawRoads;
  const effectiveBarriers = avoidBlocked ? [...barriers, ...landslidePointBarriers(reportedLandslides)] : barriers;
  const stops = selections as JourneySelection[];
  const eligibleRoads = avoidBlocked ? roads.filter((road) => road.status !== 'blocked') : roads;
  const legs: HybridLegPlan[] = [];
  let alternatives: ScenarioRoute[] = [];
  const terrainCovered = new Set<number>();

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const directDist = dist(a.origin, b.origin);
    if (directDist < 0.001) {
      return { kind: 'same-location', legs: [], alternatives: [], terrainCoveredStops: [] };
    }
    const anchorA = resolveAnchor(roads, a, avoidBlocked, accessLimitM);
    const anchorB = resolveAnchor(roads, b, avoidBlocked, accessLimitM);
    const offA = anchorA
      ? a.source.startsWith('household:')
        ? dist(a.origin, anchorA.point)
        : anchorA.distance
      : Infinity;
    const offB = anchorB
      ? b.source.startsWith('household:')
        ? dist(b.origin, anchorB.point)
        : anchorB.distance
      : Infinity;
    const needTerrainA = anchorA
      ? a.source.startsWith('household:')
        ? offA > 0.01
        : !isNamedPlace(a.source) && offA > offRoadThresholdM
      : true;
    const needTerrainB = anchorB
      ? b.source.startsWith('household:')
        ? offB > 0.01
        : !isNamedPlace(b.source) && offB > offRoadThresholdM
      : true;
    const directFallback: TerrainGap = { from: a.origin, to: b.origin, kind: 'direct' };

    // Case 1: Both anchors exist on eligible roads and connect without crossing closures.
    if (anchorA && anchorB && dist(anchorA.point, anchorB.point) >= 0.001) {
      const roadRoute = selectedRoadJourney(roads, anchorA, anchorB, avoidBlocked, mode);
      if (roadRoute) {
        if (needTerrainA && needTerrainB && offA + offB >= directDist) {
          legs.push({ legIndex: i, pieces: [{ kind: 'terrain', gap: directFallback }] });
          terrainCovered.add(i);
          terrainCovered.add(i + 1);
          continue;
        }
        const pieces: HybridLegPiece[] = [];
        if (needTerrainA) {
          const entry = safeRoadEndpoint(roadRoute.points, false, effectiveBarriers);
          pieces.push({ kind: 'terrain', gap: { from: a.origin, to: entry, kind: 'approach-start' } });
          terrainCovered.add(i);
        }
        pieces.push({ kind: 'road', route: roadRoute });
        if (needTerrainB) {
          const exit = safeRoadEndpoint(roadRoute.points, true, effectiveBarriers);
          pieces.push({ kind: 'terrain', gap: { from: exit, to: b.origin, kind: 'approach-end' } });
          terrainCovered.add(i + 1);
        }
        if (stops.length === 2 && !needTerrainA && !needTerrainB) {
          alternatives = roadRoute.alternatives ?? [];
        }
        legs.push({
          legIndex: i,
          pieces,
          ...(needTerrainA || needTerrainB ? { directFallback } : {})
        });
        continue;
      }
    }

    // Case 2: Same road anchor (both points snap to the same road point).
    if (anchorA && anchorB && dist(anchorA.point, anchorB.point) < 0.001) {
      legs.push({ legIndex: i, pieces: [{ kind: 'terrain', gap: directFallback }] });
      terrainCovered.add(i);
      terrainCovered.add(i + 1);
      continue;
    }

    // Case 3–6: Cut/blocked road, disconnected networks, or off-road endpoints.
    // Safety-first lexicographic ranking: minimise road landslide-risk exposure first,
    // then unverified road exposure, and compare distance only when danger is equal.
    type Candidate = {
      riskM: number;
      uncertainM: number;
      cost: number;
      pieces: HybridLegPiece[];
      coversA: boolean;
      coversB: boolean;
    };
    const candidates: Candidate[] = [
      {
        riskM: 0,
        uncertainM: 0,
        cost: directDist * TERRAIN_COST_WEIGHT,
        pieces: [{ kind: 'terrain', gap: directFallback }],
        coversA: true,
        coversB: true
      }
    ];

    const compA = anchorA ? reachableComponent(eligibleRoads, anchorA) : [];
    const compB = anchorB ? reachableComponent(eligibleRoads, anchorB) : [];
    const samplesA = anchorA ? sampleComponentPoints(compA, eligibleRoads, anchorA, effectiveBarriers) : [];
    const samplesB = anchorB ? sampleComponentPoints(compB, eligibleRoads, anchorB, effectiveBarriers) : [];

    // Option A: Follow intact road from A -> terrain bridge -> resume intact road to B.
    if (anchorA && anchorB && samplesA.length && samplesB.length) {
      const bridge = closestPairBetween(samplesA, samplesB);
      if (bridge && bridge.distance >= 0.001) {
        const road1 =
          dist(anchorA.point, bridge.a.point) >= 0.001
            ? selectedRoadJourney(eligibleRoads, anchorA, bridge.a.anchor, avoidBlocked, mode)
            : null;
        const road2 =
          dist(bridge.b.point, anchorB.point) >= 0.001
            ? selectedRoadJourney(eligibleRoads, bridge.b.anchor, anchorB, avoidBlocked, mode)
            : null;
        const road1Valid = dist(anchorA.point, bridge.a.point) < 0.001 || road1 !== null;
        const road2Valid = dist(bridge.b.point, anchorB.point) < 0.001 || road2 !== null;
        if (road1Valid && road2Valid) {
          const pieces: HybridLegPiece[] = [];
          let roadM = 0;
          let terrainM = bridge.distance;
          let riskM = 0;
          let uncertainM = 0;
          if (needTerrainA) {
            pieces.push({ kind: 'terrain', gap: { from: a.origin, to: anchorA.point, kind: 'approach-start' } });
            terrainM += offA;
          }
          if (road1) {
            pieces.push({ kind: 'road', route: road1 });
            roadM += road1.lengthKm * 1000;
            const e = routeHazardExposure(road1);
            riskM += e.riskM;
            uncertainM += e.uncertainM;
          }
          pieces.push({ kind: 'terrain', gap: { from: bridge.a.point, to: bridge.b.point, kind: 'bridge' } });
          if (road2) {
            pieces.push({ kind: 'road', route: road2 });
            roadM += road2.lengthKm * 1000;
            const e = routeHazardExposure(road2);
            riskM += e.riskM;
            uncertainM += e.uncertainM;
          }
          if (needTerrainB) {
            pieces.push({ kind: 'terrain', gap: { from: anchorB.point, to: b.origin, kind: 'approach-end' } });
            terrainM += offB;
          }
          candidates.push({
            riskM,
            uncertainM,
            cost: roadM * ROAD_COST_WEIGHT + terrainM * TERRAIN_COST_WEIGHT,
            pieces,
            coversA: needTerrainA,
            coversB: needTerrainB
          });
        }
      }
    }

    // Option B: Follow intact road from A as close as possible to B -> terrain to B.
    if (anchorA && samplesA.length) {
      const leave = closestSampleToPoint(samplesA, b.origin);
      if (leave && dist(leave.point, b.origin) >= 0.001) {
        const road1 =
          dist(anchorA.point, leave.point) >= 0.001
            ? selectedRoadJourney(eligibleRoads, anchorA, leave.anchor, avoidBlocked, mode)
            : null;
        if (dist(anchorA.point, leave.point) < 0.001 || road1 !== null) {
          const pieces: HybridLegPiece[] = [];
          let roadM = 0;
          let terrainM = dist(leave.point, b.origin);
          let riskM = 0;
          let uncertainM = 0;
          if (needTerrainA) {
            pieces.push({ kind: 'terrain', gap: { from: a.origin, to: anchorA.point, kind: 'approach-start' } });
            terrainM += offA;
          }
          if (road1) {
            pieces.push({ kind: 'road', route: road1 });
            roadM += road1.lengthKm * 1000;
            const e = routeHazardExposure(road1);
            riskM += e.riskM;
            uncertainM += e.uncertainM;
          }
          pieces.push({ kind: 'terrain', gap: { from: leave.point, to: b.origin, kind: 'approach-end' } });
          candidates.push({
            riskM,
            uncertainM,
            cost: roadM * ROAD_COST_WEIGHT + terrainM * TERRAIN_COST_WEIGHT,
            pieces,
            coversA: needTerrainA,
            coversB: true
          });
        }
      }
    }

    // Option C: Terrain from A to nearest intact road reaching B -> follow intact road to B.
    if (anchorB && samplesB.length) {
      const rejoin = closestSampleToPoint(samplesB, a.origin);
      if (rejoin && dist(a.origin, rejoin.point) >= 0.001) {
        const road2 =
          dist(rejoin.point, anchorB.point) >= 0.001
            ? selectedRoadJourney(eligibleRoads, rejoin.anchor, anchorB, avoidBlocked, mode)
            : null;
        if (dist(rejoin.point, anchorB.point) < 0.001 || road2 !== null) {
          const pieces: HybridLegPiece[] = [];
          let roadM = 0;
          let terrainM = dist(a.origin, rejoin.point);
          let riskM = 0;
          let uncertainM = 0;
          pieces.push({ kind: 'terrain', gap: { from: a.origin, to: rejoin.point, kind: 'approach-start' } });
          if (road2) {
            pieces.push({ kind: 'road', route: road2 });
            roadM += road2.lengthKm * 1000;
            const e = routeHazardExposure(road2);
            riskM += e.riskM;
            uncertainM += e.uncertainM;
          }
          if (needTerrainB) {
            pieces.push({ kind: 'terrain', gap: { from: anchorB.point, to: b.origin, kind: 'approach-end' } });
            terrainM += offB;
          }
          candidates.push({
            riskM,
            uncertainM,
            cost: roadM * ROAD_COST_WEIGHT + terrainM * TERRAIN_COST_WEIGHT,
            pieces,
            coversA: true,
            coversB: needTerrainB
          });
        }
      }
    }

    candidates.sort((x, y) => x.riskM - y.riskM || x.uncertainM - y.uncertainM || x.cost - y.cost);
    const best = candidates[0];
    if (best.coversA) terrainCovered.add(i);
    if (best.coversB) terrainCovered.add(i + 1);
    const isDirectOnly =
      best.pieces.length === 1 && best.pieces[0].kind === 'terrain' && best.pieces[0].gap.kind === 'direct';
    legs.push({
      legIndex: i,
      pieces: best.pieces,
      ...(isDirectOnly ? {} : { directFallback })
    });
  }

  return {
    kind: 'ready',
    legs,
    alternatives,
    terrainCoveredStops: [...terrainCovered].sort((a, b) => a - b)
  };
}
