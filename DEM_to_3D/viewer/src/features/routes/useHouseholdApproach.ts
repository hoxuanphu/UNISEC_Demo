import { useEffect, useMemo, useState } from 'react';
import type { Hazard, RoadSegment, ScenarioRoute } from '../../types/dear';
import type { GeometryRecord } from '../../geo/vector/types';
import { selectAnalysisTerrain } from '../../terrain/analysisTerrain';
import { withinArea } from '../../geo/areaGeometry';
import { projectedPathLength } from '../../geo/pathGeometry';
import type { FootBarrier, FootPath, FootSearch } from '../../terrain/householdPath';
import type { LocalNetwork } from '../../data/localNetwork';
import { localConditionAreas } from '../../domain/roads/localRoadConditions';
import { routeStatus } from '../../domain/roads/roadConditions';
import { roadExclusions } from '../../domain/roads/rescueExclusions';
import { cutSectionId, isCutSection, uncutRoadId } from '../../domain/roads/roadSections';
import {
  landslidePointBarriers,
  normalizeTravelMode,
  planHybridJourney,
  type ReportedLandslidePoint,
  type TerrainGap
} from '../../domain/roads/hybridRoutePlan';
import { observationOf } from '../observations/model';
import type { PresenceCluster } from '../presence/residentPresence';
import { roadProjected } from '../../geo/projection';
import type { useRoadJourney } from './useRoadJourney';

export type TerrainApproachStatus = 'idle' | 'computing' | 'ready' | 'unavailable';

const EMPTY_SET: ReadonlySet<number> = new Set();
const noClusters: readonly PresenceCluster[] = [];
const noHazards: readonly Hazard[] = [];

/**
 * Collect all reported/suspected landslide coordinates from incident hazards,
 * resident/field GIS observations, and household reported cuts.
 */
export function collectReportedLandslidePoints(
  hazards: readonly Hazard[] = noHazards,
  records: readonly GeometryRecord[] = [],
  clusters: ReadonlyArray<Pick<PresenceCluster, 'reportedCuts'>> = [],
  crs?: string
): ReportedLandslidePoint[] {
  const points: ReportedLandslidePoint[] = [];
  for (const hazard of hazards) {
    points.push({ x: hazard.projected.x, y: hazard.projected.y });
  }
  for (const record of records) {
    if (record.feature.geometry.type !== 'Point') continue;
    const obs = observationOf(record);
    if (!obs || !['suspected-landslide', 'water', 'road-damage'].includes(obs.kind)) continue;
    const [lon, lat] = record.feature.geometry.coordinates;
    points.push(roadProjected(lat, lon, crs));
  }
  for (const cluster of clusters) {
    for (const cut of cluster.reportedCuts ?? []) {
      points.push(roadProjected(cut.latitude, cut.longitude, crs));
    }
  }
  return points;
}

export function approachBarriers(
  network: LocalNetwork | null,
  records: GeometryRecord[],
  reportedLandslides: readonly ReportedLandslidePoint[] = [],
  crs?: string
): FootBarrier[] {
  const effectiveCrs = crs ?? network?.crs;
  const project = (ring: number[][]) => ring.map(([lon, lat]) => roadProjected(lat, lon, effectiveCrs));
  return [
    ...(network?.areas ?? []).map((area) => ({ ring: project(area.coordinates) })),
    ...localConditionAreas(records).map((area) => ({
      ring: project(area.coordinates),
      holes: area.holes?.map(project)
    })),
    ...landslidePointBarriers(reportedLandslides)
  ];
}

/** A road anchor may fall inside a water or slide polygon. Walk back along
 * the connected road before starting the terrain search, without changing orders. */
export function lastApproachPoint(points: ScenarioRoute['points'], barriers: FootBarrier[]) {
  const outside = (point: ScenarioRoute['points'][number]) =>
    !barriers.some((b) => withinArea(point, b.ring) && !b.holes?.some((h) => withinArea(point, h)));
  const last = points.at(-1)!;
  if (outside(last)) return last;
  for (let i = points.length - 1; i > 0; i--) {
    const a = points[i],
      b = points[i - 1];
    const n = Math.ceil(Math.hypot(a.x - b.x, a.y - b.y) / 10);
    for (let j = 1; j <= n; j++) {
      const p = { x: a.x + ((b.x - a.x) * j) / n, y: a.y + ((b.y - a.y) * j) / n };
      if (outside(p)) return p;
    }
  }
  return last;
}

type TerrainRequest = {
  legIndex: number;
  pieceIndex: number;
  gap: TerrainGap;
  search: FootSearch;
};
type WorkerResult = {
  requests: TerrainRequest[];
  paths: Array<FootPath | null>;
  fallbackLegs: Map<number, FootPath | null>;
};

const gapSide = (kind: TerrainGap['kind']): 'start' | 'end' | 'bridge' | 'terrain' =>
  kind === 'approach-start' ? 'start' : kind === 'approach-end' ? 'end' : kind === 'bridge' ? 'bridge' : 'terrain';

/**
 * Unified hybrid routing hook: prioritises intact existing roads first, then
 * computes gentle-slope DEM terrain paths via Web Worker for any road gaps,
 * blocked road bypasses, or off-road endpoints.
 */
export function useHouseholdApproach(
  journey: ReturnType<typeof useRoadJourney>,
  roads: RoadSegment[],
  models: Parameters<typeof selectAnalysisTerrain>[0],
  network: LocalNetwork | null,
  records: GeometryRecord[],
  hazards: readonly Hazard[] = noHazards,
  clusters: readonly PresenceCluster[] = noClusters,
  crs = network?.crs
): {
  route: ScenarioRoute | null;
  terrainStatus: TerrainApproachStatus;
  alternatives: ScenarioRoute[];
  advised: boolean;
  terrainCoveredStops: ReadonlySet<number>;
} {
  const { open, selections, preference, avoidBlocked } = journey;
  const mode = normalizeTravelMode(preference);
  const reportedLandslides = useMemo(
    () => collectReportedLandslidePoints(hazards, records, clusters, crs),
    [hazards, records, clusters, crs]
  );
  const barriers = useMemo(
    () => (avoidBlocked ? approachBarriers(network, records, reportedLandslides, crs) : []),
    [avoidBlocked, network, records, reportedLandslides, crs]
  );
  const plan = useMemo(() => {
    if (!open || preference === 'conditions') return null;
    return planHybridJourney(roads, selections, mode, avoidBlocked, barriers, undefined, 35, reportedLandslides);
  }, [open, preference, roads, selections, mode, avoidBlocked, barriers, reportedLandslides]);

  const terrainBarriers = useMemo(
    () => (open && avoidBlocked && preference !== 'conditions' ? [...barriers, ...roadExclusions(roads)] : barriers),
    [open, preference, avoidBlocked, barriers, roads]
  );
  const terrainAnalysis = useMemo(() => selectAnalysisTerrain(models), [models]);
  const gradeRef = mode === 'vehicle' ? 0.12 : 0.2;

  const requests = useMemo<TerrainRequest[]>(() => {
    if (!open || !plan || plan.kind !== 'ready') return [];
    const tiles = terrainAnalysis?.tiles ?? [];
    if (!tiles.length) return [];
    const list: TerrainRequest[] = [];
    for (const leg of plan.legs) {
      leg.pieces.forEach((piece, pieceIndex) => {
        if (piece.kind !== 'terrain') return;
        list.push({
          legIndex: leg.legIndex,
          pieceIndex,
          gap: piece.gap,
          search: {
            start: piece.gap.from,
            end: piece.gap.to,
            tiles,
            barriers: terrainBarriers,
            maxSpanM: 30_000,
            gradeRef,
            safetyFirst: avoidBlocked
          }
        });
      });
    }
    return list;
  }, [open, plan, terrainAnalysis, terrainBarriers, gradeRef, avoidBlocked]);

  const hasPlannedTerrain = useMemo(
    () => Boolean(plan?.legs.some((leg) => leg.pieces.some((piece) => piece.kind === 'terrain'))),
    [plan]
  );

  const [result, setResult] = useState<WorkerResult | null>(null);
  useEffect(() => {
    if (!requests.length || !plan) {
      setResult(null);
      return;
    }
    let cancelled = false;
    let worker: Worker | undefined;
    const tiles = terrainAnalysis?.tiles ?? [];
    const runWorker = (jobs: FootSearch[], onDone: (paths: Array<FootPath | null>) => void) => {
      try {
        worker = new Worker(new URL('../../terrain/householdPath.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<Array<FootPath | null>>) => {
          worker?.terminate();
          worker = undefined;
          if (!cancelled) onDone(data);
        };
        worker.onerror = () => {
          worker?.terminate();
          worker = undefined;
          if (!cancelled) onDone(jobs.map(() => null));
        };
        worker.postMessage(jobs);
      } catch {
        if (!cancelled) onDone(jobs.map(() => null));
      }
    };
    runWorker(
      requests.map((item) => item.search),
      (paths) => {
        // If any bridge/approach gap failed on a leg with a direct terrain fallback, try direct terrain once.
        const failedLegIndices = new Set<number>();
        requests.forEach((req, idx) => {
          if (!paths[idx]) failedLegIndices.add(req.legIndex);
        });
        const fallbacks = [...failedLegIndices].flatMap((legIdx) => {
          const leg = plan.legs[legIdx];
          return leg?.directFallback
            ? [
                {
                  legIndex: legIdx,
                  search: {
                    start: leg.directFallback.from,
                    end: leg.directFallback.to,
                    tiles,
                    barriers: terrainBarriers,
                    maxSpanM: 30_000,
                    gradeRef,
                    safetyFirst: avoidBlocked
                  }
                }
              ]
            : [];
        });
        if (!fallbacks.length) {
          setResult({ requests, paths, fallbackLegs: new Map() });
          return;
        }
        runWorker(
          fallbacks.map((item) => item.search),
          (fallbackPaths) => {
            const fallbackLegs = new Map<number, FootPath | null>();
            fallbacks.forEach((item, idx) => fallbackLegs.set(item.legIndex, fallbackPaths[idx]));
            setResult({ requests, paths, fallbackLegs });
          }
        );
      }
    );
    return () => {
      cancelled = true;
      worker?.terminate();
    };
  }, [requests, plan, terrainAnalysis, terrainBarriers, gradeRef, avoidBlocked]);

  return useMemo(() => {
    if (open && preference === 'conditions')
      return {
        route: journey.route,
        alternatives: journey.alternatives,
        advised: journey.advised,
        terrainStatus: 'idle' as const,
        terrainCoveredStops: EMPTY_SET
      };
    if (!open || !plan || plan.kind !== 'ready') {
      return {
        route: null,
        terrainStatus: 'idle' as TerrainApproachStatus,
        alternatives: [],
        advised: true,
        terrainCoveredStops: EMPTY_SET
      };
    }
    const terrainCoveredStops = new Set<number>(plan.terrainCoveredStops);

    // Pure intact road route (no terrain gaps needed): reuse road journey's route/alternatives directly.
    if (!hasPlannedTerrain) {
      if (selections.length === 2 && journey.route && (!avoidBlocked || !reportedLandslides.length)) {
        return {
          route: journey.route,
          terrainStatus: 'idle' as TerrainApproachStatus,
          alternatives: journey.alternatives,
          advised: journey.advised,
          terrainCoveredStops: EMPTY_SET
        };
      }
      const stitched = stitchHybridRoute(plan.legs, new Map(), new Map(), mode, avoidBlocked);
      // Resolve the choice against the plan that includes reported hazards.
      // A route from the unfiltered road analysis may no longer be valid here.
      const selected = plan.alternatives.find((route) => route.id === journey.choice);
      return {
        route: selected ?? stitched,
        terrainStatus: 'idle' as TerrainApproachStatus,
        alternatives:
          selected && stitched
            ? [stitched, ...plan.alternatives.filter((route) => route !== selected)]
            : plan.alternatives,
        advised: !selected,
        terrainCoveredStops: EMPTY_SET
      };
    }

    if (!requests.length) {
      return {
        route: null,
        terrainStatus: 'unavailable' as TerrainApproachStatus,
        alternatives: [],
        advised: true,
        terrainCoveredStops
      };
    }
    if (result?.requests !== requests) {
      return {
        route: null,
        terrainStatus: 'computing' as TerrainApproachStatus,
        alternatives: [],
        advised: true,
        terrainCoveredStops
      };
    }

    const solvedByPiece = new Map<string, FootPath | null>();
    requests.forEach((req, idx) => solvedByPiece.set(`${req.legIndex}:${req.pieceIndex}`, result.paths[idx]));
    // Check every leg is solvable (either all its terrain pieces succeeded, or its direct fallback succeeded).
    for (const leg of plan.legs) {
      const pieceFailed = leg.pieces.some(
        (piece, pieceIdx) => piece.kind === 'terrain' && !solvedByPiece.get(`${leg.legIndex}:${pieceIdx}`)
      );
      if (pieceFailed && !result.fallbackLegs.get(leg.legIndex)) {
        return {
          route: null,
          terrainStatus: 'unavailable' as TerrainApproachStatus,
          alternatives: [],
          advised: true,
          terrainCoveredStops
        };
      }
      if (pieceFailed && result.fallbackLegs.get(leg.legIndex)) {
        terrainCoveredStops.add(leg.legIndex);
        terrainCoveredStops.add(leg.legIndex + 1);
      }
    }

    const stitched = stitchHybridRoute(plan.legs, solvedByPiece, result.fallbackLegs, mode, avoidBlocked);
    return {
      route: stitched,
      terrainStatus: stitched ? ('ready' as TerrainApproachStatus) : ('unavailable' as TerrainApproachStatus),
      alternatives: [],
      advised: true,
      terrainCoveredStops
    };
  }, [
    open,
    plan,
    hasPlannedTerrain,
    preference,
    selections.length,
    reportedLandslides,
    journey.route,
    journey.alternatives,
    journey.advised,
    journey.choice,
    requests,
    result,
    mode,
    avoidBlocked
  ]);
}

function stitchHybridRoute(
  legs: ReturnType<typeof planHybridJourney>['legs'],
  solvedByPiece: Map<string, FootPath | null>,
  fallbackLegs: Map<number, FootPath | null>,
  mode: string,
  avoidBlocked: boolean
): ScenarioRoute | null {
  const segs: RoadSegment[] = [];
  const points: Array<{ x: number; y: number }> = [];
  const approaches: NonNullable<ScenarioRoute['approaches']> = [];
  const usedIds = new Set<string>();
  let uniqueCounter = 2000;

  const appendPoints = (nextPoints: ReadonlyArray<{ x: number; y: number }>) => {
    for (const p of nextPoints) {
      const prev = points.at(-1);
      if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 1e-6) continue;
      points.push(p);
    }
  };

  for (const leg of legs) {
    const pieceFailed = leg.pieces.some(
      (piece, pieceIdx) => piece.kind === 'terrain' && !solvedByPiece.get(`${leg.legIndex}:${pieceIdx}`)
    );
    if (pieceFailed) {
      const fallback = fallbackLegs.get(leg.legIndex);
      if (!fallback) return null;
      approaches.push({ side: 'terrain', path: fallback });
      appendPoints(fallback.points);
      continue;
    }
    for (let pieceIdx = 0; pieceIdx < leg.pieces.length; pieceIdx++) {
      const piece = leg.pieces[pieceIdx];
      if (piece.kind === 'road') {
        for (const seg of piece.route.segs) {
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
        appendPoints(piece.route.points);
      } else {
        const path = solvedByPiece.get(`${leg.legIndex}:${pieceIdx}`);
        if (!path) return null;
        approaches.push({ side: gapSide(piece.gap.kind), path });
        appendPoints(path.points);
      }
    }
  }

  if (points.length < 2) return null;
  const start = points[0],
    end = points.at(-1)!;
  const hasRoad = segs.length > 0;
  const hasTerrain = approaches.length > 0;
  const name: [string, string] =
    hasRoad && hasTerrain
      ? ['Tuyến đường & địa hình', 'Road & terrain route']
      : hasTerrain
        ? ['Tuyến men theo địa hình', 'Terrain path']
        : ['Tuyến đã chọn', 'Selected route'];
  return {
    id: `hybrid:${mode}:${avoidBlocked}:${start.x.toFixed(1)},${start.y.toFixed(1)}:${end.x.toFixed(1)},${end.y.toFixed(1)}:${points.length}:${segs.length}`,
    communityId: '',
    type: 'candidate',
    name,
    points,
    segs,
    status: hasRoad ? routeStatus({ status: 'open', segs }) : 'open',
    lengthKm: projectedPathLength(points) / 1000,
    ...(approaches.length ? { approaches } : {})
  };
}
