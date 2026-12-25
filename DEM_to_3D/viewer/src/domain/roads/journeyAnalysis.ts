import type { RoadSegment, ScenarioRoute } from '../../types/dear';
import { projectedPathLength } from '../../geo/pathGeometry';
import { routeStatus } from './roadConditions';
import { cutSectionId, isCutSection, uncutRoadId } from './roadSections';
import { nearestRoadAnchor, selectedRoadJourney, type RoadAnchor, type JourneyPreference } from './selectedRoadJourney';
export const JOURNEY_ACCESS_LIMIT_M = 5_000;
export type JourneySelection = {
  origin: { x: number; y: number };
  source: string;
  label?: string;
  /** Reachable road point from a dispatch, distinct from the household location. */
  roadOrigin?: { x: number; y: number };
  /** Restrict a named place to its source network when choosing its road anchor. */
  roadIds?: readonly string[];
};
export type JourneyEndpoint = JourneySelection & {
  anchor: RoadAnchor | null;
  problem: 'too-far' | 'blocked' | null;
};
export type JourneyResultKind =
  | 'incomplete'
  | 'endpoint-unavailable'
  | 'same-location'
  | 'same-connection'
  | 'blocked-network'
  | 'disconnected'
  | 'route';
export type JourneyAnalysis = {
  start: JourneyEndpoint | null;
  end: JourneyEndpoint | null;
  route: ScenarioRoute | null;
  /** Other unblocked routes between the same points (resident advice only). */
  alternatives: ScenarioRoute[];
  kind: JourneyResultKind;
};
export type MultiStopJourneyAnalysis = JourneyAnalysis & {
  stops: Array<JourneyEndpoint | null>;
};

function resolveSelection(
  roads: RoadSegment[],
  selection: JourneySelection | null,
  avoidBlocked: boolean,
  accessLimitM: number
): JourneyEndpoint | null {
  if (!selection) return null;
  const scope = selection.roadIds ? new Set(selection.roadIds) : null;
  const sourceRoads = scope ? roads.filter((road) => scope.has(road.id)) : roads;
  const eligible = avoidBlocked ? sourceRoads.filter((road) => road.status !== 'blocked') : sourceRoads;
  const anchor = nearestRoadAnchor(
    eligible,
    selection.roadOrigin ?? selection.origin,
    selection.roadOrigin ? 1 : accessLimitM
  );
  if (anchor) return { ...selection, anchor, problem: null };
  const nearby = nearestRoadAnchor(sourceRoads, selection.origin, accessLimitM);
  return {
    ...selection,
    anchor: null,
    problem: nearby ? 'blocked' : 'too-far'
  };
}

/** Matching uses the same eligible roads as routing. A connector is an unverified
 * straight-line offset, never an additional navigable road or a new graph edge. */
export function analyseRoadJourney(
  roads: RoadSegment[],
  a: JourneySelection | null,
  b: JourneySelection | null,
  avoidBlocked: boolean,
  accessLimitM = JOURNEY_ACCESS_LIMIT_M,
  preference: JourneyPreference = 'distance'
): JourneyAnalysis {
  if (preference === 'rescue-foot') avoidBlocked = true;
  const start = resolveSelection(roads, a, avoidBlocked, accessLimitM),
    end = resolveSelection(roads, b, avoidBlocked, accessLimitM);
  const result = (kind: JourneyResultKind, route: ScenarioRoute | null = null): JourneyAnalysis => ({
    start,
    end,
    kind,
    route,
    alternatives: (route as { alternatives?: ScenarioRoute[] } | null)?.alternatives ?? []
  });
  if (!start || !end) return result('incomplete');
  if (!start.anchor || !end.anchor) return result('endpoint-unavailable');
  if (Math.hypot(start.origin.x - end.origin.x, start.origin.y - end.origin.y) < 0.001) return result('same-location');
  if (Math.hypot(start.anchor.point.x - end.anchor.point.x, start.anchor.point.y - end.anchor.point.y) < 0.001)
    return result('same-connection');
  const route = selectedRoadJourney(roads, start.anchor, end.anchor, avoidBlocked, preference);
  if (route) return result('route', route);
  // Explain a blocked graph separately from absent topology. Never create a
  // cross-road link or try another disconnected road to force a successful route.
  if (avoidBlocked && selectedRoadJourney(roads, start.anchor, end.anchor, false)) return result('blocked-network');
  return result('disconnected');
}

/** Route through 2 or more ordered stops on the mapped road network. */
export function analyseMultiStopJourney(
  roads: RoadSegment[],
  selections: ReadonlyArray<JourneySelection | null>,
  avoidBlocked: boolean,
  accessLimitM = JOURNEY_ACCESS_LIMIT_M,
  preference: JourneyPreference = 'distance'
): MultiStopJourneyAnalysis {
  if (selections.length <= 2) {
    const twoStop = analyseRoadJourney(
      roads,
      selections[0] ?? null,
      selections[1] ?? null,
      avoidBlocked,
      accessLimitM,
      preference
    );
    return { ...twoStop, stops: [twoStop.start, twoStop.end] };
  }
  const effectiveAvoidBlocked = preference === 'rescue-foot' ? true : avoidBlocked;
  const stops = selections.map((selection) => resolveSelection(roads, selection, effectiveAvoidBlocked, accessLimitM));
  const start = stops[0] ?? null;
  const end = stops.at(-1) ?? null;
  const result = (kind: JourneyResultKind, route: ScenarioRoute | null = null): MultiStopJourneyAnalysis => ({
    start,
    end,
    stops,
    kind,
    route,
    alternatives: []
  });
  if (stops.some((stop) => !stop)) return result('incomplete');
  if (stops.some((stop) => !stop?.anchor)) return result('endpoint-unavailable');
  const resolved = stops as JourneyEndpoint[];
  const segs: RoadSegment[] = [];
  const points: Array<{ x: number; y: number }> = [];
  const usedIds = new Set<string>();
  let uniqueCounter = 1000;
  for (let i = 0; i < resolved.length - 1; i++) {
    const a = resolved[i];
    const b = resolved[i + 1];
    if (Math.hypot(a.origin.x - b.origin.x, a.origin.y - b.origin.y) < 0.001) return result('same-location');
    if (Math.hypot(a.anchor!.point.x - b.anchor!.point.x, a.anchor!.point.y - b.anchor!.point.y) < 0.001)
      return result('same-connection');
    const leg = selectedRoadJourney(roads, a.anchor!, b.anchor!, effectiveAvoidBlocked, preference);
    if (!leg) {
      if (effectiveAvoidBlocked && selectedRoadJourney(roads, a.anchor!, b.anchor!, false))
        return result('blocked-network');
      return result('disconnected');
    }
    for (const seg of leg.segs) {
      const sourceRoadId = seg.sourceRoadId ?? (isCutSection(seg.id) ? uncutRoadId(seg.id) : seg.id);
      let id = seg.id;
      if (usedIds.has(id)) {
        do {
          id = cutSectionId(sourceRoadId, uniqueCounter++);
        } while (usedIds.has(id));
      }
      usedIds.add(id);
      segs.push({ ...seg, id, sourceRoadId });
    }
    if (!points.length) {
      points.push(...leg.points);
    } else if (leg.points.length) {
      const prev = points.at(-1)!;
      const first = leg.points[0];
      const skipFirst = Math.hypot(first.x - prev.x, first.y - prev.y) < 1e-6;
      points.push(...(skipFirst ? leg.points.slice(1) : leg.points));
    }
  }
  const anchorKey = resolved.map((stop) => `${stop.anchor!.roadId}:${stop.anchor!.station}`).join('|');
  const segKey = segs.map((seg) => encodeURIComponent(seg.id)).join('/');
  return result('route', {
    id: `journey-multi:${anchorKey}:${effectiveAvoidBlocked}:${preference}:path:${segKey}`,
    communityId: '',
    type: 'candidate',
    name: ['Tuyến đã chọn', 'Selected route'],
    points,
    segs,
    status: routeStatus({ status: 'open', segs }),
    lengthKm: projectedPathLength(points) / 1000
  });
}
