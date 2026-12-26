import type { FootPath, RoadSegment, ScenarioRoute } from '../../types/dear';
import { projectedPathLength } from '../../geo/pathGeometry';
import { roadCondition, routeStatus } from '../../domain/roads/roadConditions';
import { cutSectionId, isCutSection, journeyRoadIds, uncutRoadId } from '../../domain/roads/roadSections';
import {
  planHybridJourney,
  type HybridBarrier,
  type HybridLegPlan,
  type ReportedLandslidePoint,
  type TerrainGap,
  type TravelMode
} from '../../domain/roads/hybridRoutePlan';
import type { FootSearch } from '../../terrain/householdPath';
import type { TerrainTile } from '../../terrain/analysisTerrain';
import { crossesExclusion, roadExclusions } from '../../domain/roads/rescueExclusions';
import { dispatchTeamId, type DispatchOrder, type DispatchTarget } from '../tracking/dispatchOrders';
import type { RescueBase } from '../tracking/rescueBase';

type Point = { x: number; y: number };

export type RescueApproachStrategy =
  'nearest-foot' | 'alternate-base' | 'vehicle-gentle' | 'detour-road' | 'detour-terrain';

export type RescueApproachCandidateSpec = {
  id: string;
  base: RescueBase;
  mode: TravelMode;
  strategy: RescueApproachStrategy;
  title: [vi: string, en: string];
  leg: HybridLegPlan;
  barriers: HybridBarrier[];
  gradeRef: number;
};

export type RescueApproachOption = {
  id: string;
  rank: number;
  baseId: string;
  baseName: [vi: string, en: string];
  basePoint: Point;
  mode: TravelMode;
  strategy: RescueApproachStrategy;
  title: [vi: string, en: string];
  route: ScenarioRoute;
  roadLengthM: number;
  terrainLengthM: number;
  ascentM: number;
  descentM: number;
  maxGrade: number;
  /** Peak 2D DEM terrain slope angle (degrees) along terrain sections. */
  maxSlopeDeg: number;
  /** Metres of terrain crossing DEM landslide-risk slopes (> 30°). */
  terrainHazardM: number;
  /** Metres of mapped road flagged with landslide risk. */
  roadRiskM: number;
  /** Metres of mapped road unverified. */
  roadUncertainM: number;
  /** True when the entire route avoids mapped/reported landslide risk and steep DEM risk slopes. */
  safe: boolean;
  terrainLegs: NonNullable<DispatchOrder['terrainLegs']>;
  excluded: boolean;
  roadIds: string[];
};

const dist = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

/** Build a small octagonal barrier ring centred at `center` to steer an alternative terrain corridor around it. */
function obstacleDisc(center: Point, radiusM: number): HybridBarrier {
  const ring: Point[] = [];
  for (let i = 0; i < 8; i++) {
    const angle = (i * Math.PI) / 4;
    ring.push({ x: center.x + Math.cos(angle) * radiusM, y: center.y + Math.sin(angle) * radiusM });
  }
  return { ring };
}

function gapSide(kind: TerrainGap['kind']): 'start' | 'end' | 'bridge' | 'terrain' {
  return kind === 'approach-start'
    ? 'start'
    : kind === 'approach-end'
      ? 'end'
      : kind === 'bridge'
        ? 'bridge'
        : 'terrain';
}

/**
 * Generate candidate hybrid plans from Feature 3's planner across multiple rescue bases,
 * travel modes (foot & vehicle), and road detours so the coordinator receives at least 3
 * distinct approach options for an isolated household.
 */
export function buildPrimaryRescueSpecs(
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  target: DispatchTarget,
  barriers: readonly HybridBarrier[],
  reportedLandslides: readonly ReportedLandslidePoint[] = []
): RescueApproachCandidateSpec[] {
  if (!bases.length) return [];
  const sortedBases = [...bases].sort((a, b) => dist(a.projected, target.point) - dist(b.projected, target.point));
  const targetSel = { origin: target.point, source: target.id, label: target.name[0] };
  const specs: RescueApproachCandidateSpec[] = [];
  const avoid = [...barriers, ...roadExclusions(roads)];

  const addSpec = (
    id: string,
    base: RescueBase,
    mode: TravelMode,
    strategy: RescueApproachStrategy,
    title: [string, string],
    sourceRoads: RoadSegment[],
    extraBarriers: readonly HybridBarrier[] = []
  ) => {
    const combinedBarriers = extraBarriers.length ? [...avoid, ...extraBarriers] : avoid;
    const plan = planHybridJourney(
      sourceRoads,
      [{ origin: base.projected, source: `dispatch:${base.id}`, label: base.name[0] }, targetSel],
      mode,
      true,
      barriers,
      undefined,
      0.01,
      reportedLandslides
    );
    if (plan.kind !== 'ready' || !plan.legs.length) return;
    specs.push({
      id,
      base,
      mode,
      strategy,
      title,
      leg: plan.legs[0],
      barriers: combinedBarriers,
      gradeRef: mode === 'vehicle' ? 0.12 : 0.2
    });
  };

  // 1. Foot hybrid approach from up to 3 closest rescue bases (distinct entry directions).
  sortedBases.slice(0, 3).forEach((base, index) => {
    addSpec(
      `base-${base.id}-foot`,
      base,
      'foot',
      index === 0 ? 'nearest-foot' : 'alternate-base',
      [`${base.name[0]} · Đi bộ`, `${base.name[1]} · On foot`],
      roads
    );
  });

  const primaryBase = sortedBases[0];
  // 2. Vehicle-oriented gentle-slope corridor from the closest base (stricter gradeRef = 0.12).
  addSpec(
    `base-${primaryBase.id}-vehicle`,
    primaryBase,
    'vehicle',
    'vehicle-gentle',
    [`${primaryBase.name[0]} · Phương tiện (dốc thoải)`, `${primaryBase.name[1]} · Vehicle (gentle slope)`],
    roads
  );

  // 3. Road-detour variant from the closest base (exclude the longest mapped road section of spec 0).
  const firstRoadSegs = specs[0]?.leg.pieces.flatMap((piece) => (piece.kind === 'road' ? piece.route.segs : [])) ?? [];
  if (firstRoadSegs.length) {
    const longest = [...firstRoadSegs].sort((a, b) => projectedPathLength(b.points) - projectedPathLength(a.points))[0];
    const excludedId = longest.sourceRoadId ?? (isCutSection(longest.id) ? uncutRoadId(longest.id) : longest.id);
    const filteredRoads = roads.filter((road) => road.id !== excludedId && road.sourceRoadId !== excludedId);
    addSpec(
      `base-${primaryBase.id}-detour-road`,
      primaryBase,
      'foot',
      'detour-road',
      [`${primaryBase.name[0]} · Tuyến vòng thay thế`, `${primaryBase.name[1]} · Alternate detour`],
      filteredRoads
    );
  }

  // A detour may exist on foot even if every road approach shares a cut.
  if (roads.length && specs.some((s) => s.leg.pieces.some((p) => p.kind === 'road'))) {
    addSpec(
      'terrain-' + primaryBase.id,
      primaryBase,
      'foot',
      'detour-terrain',
      [primaryBase.name[0] + ' · Khảo sát lối đi bộ', primaryBase.name[1] + ' · Walking corridor'],
      []
    );
  }
  return specs;
}

/**
 * When fewer than 3 distinct routes are produced from primary specs (e.g. a single base in
 * roadless terrain), generate lateral terrain-corridor detour specs flanking the primary path.
 */
export function buildLateralTerrainSpecs(
  baseSpec: RescueApproachCandidateSpec,
  existingRoutePoints: readonly Point[],
  target: DispatchTarget
): RescueApproachCandidateSpec[] {
  if (existingRoutePoints.length < 2) return [];
  const start = baseSpec.base.projected;
  const end = target.point;
  const span = dist(start, end);
  if (span < 20) return [];
  const mid = existingRoutePoints[Math.floor(existingRoutePoints.length / 2)];
  const dx = (end.x - start.x) / span;
  const dy = (end.y - start.y) / span;
  // Perpendicular unit vector (-dy, dx) points to the left of start->end.
  // To steer a route around the left flank, block the centre and right side (and vice versa).
  const radius = Math.max(28, Math.min(140, span * 0.16));
  const shift = radius * 0.65;
  const directGap: TerrainGap = { from: start, to: end, kind: 'direct' };

  return (
    [
      {
        side: 'left',
        blockSign: -1,
        title: [`${baseSpec.base.name[0]} · Vòng sườn trái`, `${baseSpec.base.name[1]} · Left flank corridor`] as [
          string,
          string
        ]
      },
      {
        side: 'right',
        blockSign: 1,
        title: [`${baseSpec.base.name[0]} · Vòng sườn phải`, `${baseSpec.base.name[1]} · Right flank corridor`] as [
          string,
          string
        ]
      }
    ] as const
  ).map(({ side, blockSign, title }) => {
    // Two overlapping discs cover the midpoint and the opposite side, forcing the path to the chosen flank.
    const centerDisc = obstacleDisc(mid, radius * 0.75);
    const sideDisc = obstacleDisc({ x: mid.x + -dy * shift * blockSign, y: mid.y + dx * shift * blockSign }, radius);
    return {
      id: `${baseSpec.id}-lateral-${side}`,
      base: baseSpec.base,
      mode: 'foot' as TravelMode,
      strategy: 'detour-terrain' as RescueApproachStrategy,
      title,
      leg: { legIndex: 0, pieces: [{ kind: 'terrain', gap: directGap }] },
      barriers: [...baseSpec.barriers, centerDisc, sideDisc],
      gradeRef: 0.2
    };
  });
}

export type RescueSearchJob = {
  specIndex: number;
  pieceIndex: number;
  gap: TerrainGap;
  search: FootSearch;
};

export function collectRescueJobs(
  specs: readonly RescueApproachCandidateSpec[],
  tiles: TerrainTile[]
): RescueSearchJob[] {
  const jobs: RescueSearchJob[] = [];
  specs.forEach((spec, specIndex) => {
    spec.leg.pieces.forEach((piece, pieceIndex) => {
      if (piece.kind !== 'terrain') return;
      jobs.push({
        specIndex,
        pieceIndex,
        gap: piece.gap,
        search: {
          start: piece.gap.from,
          end: piece.gap.to,
          tiles,
          barriers: spec.barriers,
          maxSpanM: 30_000,
          gradeRef: spec.gradeRef,
          safetyFirst: true
        }
      });
    });
  });
  return jobs;
}

export function assembleRescueOptions(
  specs: readonly RescueApproachCandidateSpec[],
  jobs: readonly RescueSearchJob[],
  solvedPaths: ReadonlyArray<FootPath | null>,
  allRoads: RoadSegment[]
): RescueApproachOption[] {
  const solvedByKey = new Map<string, FootPath | null>();
  jobs.forEach((job, index) => solvedByKey.set(`${job.specIndex}:${job.pieceIndex}`, solvedPaths[index] ?? null));

  const options: RescueApproachOption[] = [];
  specs.forEach((spec, specIndex) => {
    const segs: RoadSegment[] = [];
    const points: Point[] = [];
    const terrainLegs: NonNullable<DispatchOrder['terrainLegs']> = [];
    const approaches: NonNullable<ScenarioRoute['approaches']> = [];
    const usedIds = new Set<string>();
    let uniqueCounter = 4000 + specIndex * 100;
    let failed = false;

    const append = (dest: Point[], src: readonly Point[]) => {
      for (const p of src) {
        const prev = dest.at(-1);
        if (prev && dist(prev, p) < 1e-6) continue;
        dest.push(p);
      }
    };

    for (let pieceIndex = 0; pieceIndex < spec.leg.pieces.length; pieceIndex++) {
      const piece = spec.leg.pieces[pieceIndex];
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
        if (points.length && dist(points.at(-1)!, piece.route.points[0]) > 1e-6) return;
        append(points, piece.route.points);
      } else {
        const path = solvedByKey.get(`${specIndex}:${pieceIndex}`);
        if (!path) {
          failed = true;
          break;
        }
        approaches.push({ side: gapSide(piece.gap.kind), path });
        if (points.length && dist(points.at(-1)!, path.points[0]) > 1e-6) return;
        const from = Math.max(0, points.length - 1);
        const { points: vertices, ...metrics } = path;
        append(points, vertices);
        terrainLegs.push({ from, to: points.length - 1, ...metrics });
      }
    }
    if (failed || points.length < 2) return;

    const validPaths = approaches.flatMap((item) => (item.path ? [item.path] : []));
    const terrainLengthM = validPaths.reduce((sum, path) => sum + path.lengthM, 0);
    const totalLengthM = projectedPathLength(points);
    const roadLengthM = Math.max(0, totalLengthM - terrainLengthM);
    const ascentM = validPaths.reduce((sum, path) => sum + path.ascentM, 0);
    const descentM = validPaths.reduce((sum, path) => sum + path.descentM, 0);
    const maxGrade = validPaths.length ? Math.max(...validPaths.map((path) => path.maxGrade)) : 0;
    const maxSlopeDeg = validPaths.length ? Math.max(...validPaths.map((path) => path.maxSlopeDeg ?? 0)) : 0;
    const terrainHazardM = validPaths.reduce((sum, path) => sum + (path.hazardLengthM ?? 0), 0);
    let roadRiskM = 0;
    let roadUncertainM = 0;
    for (const seg of segs) {
      const cond = roadCondition(seg);
      const len = projectedPathLength(seg.points);
      if (cond === 'risk' || cond === 'blocked') roadRiskM += len;
      else if (cond === 'uncertain') roadUncertainM += len;
    }
    const excluded = crossesExclusion(points, spec.barriers) || segs.some((s) => !!s.landslideAreaId);
    const safe =
      !excluded &&
      roadRiskM === 0 &&
      terrainHazardM === 0 &&
      roadUncertainM === 0 &&
      validPaths.every((path) => path.hazardLengthM === 0 && (path.maxSlopeDeg ?? Infinity) <= 30) &&
      !(spec.mode === 'vehicle' && terrainLengthM > 0);

    const route: ScenarioRoute = {
      id: `rescue-opt:${spec.id}:${Math.round(totalLengthM)}`,
      communityId: '',
      type: 'candidate',
      name: spec.title,
      points,
      segs,
      status: segs.length ? routeStatus({ status: 'open', segs }) : 'open',
      lengthKm: totalLengthM / 1000,
      ...(approaches.length ? { approaches } : {})
    };
    options.push({
      id: spec.id,
      rank: 0,
      baseId: spec.base.id,
      baseName: spec.base.name,
      basePoint: spec.base.projected,
      mode: spec.mode,
      strategy: spec.strategy,
      title: spec.title,
      route,
      roadLengthM,
      terrainLengthM,
      ascentM,
      descentM,
      maxGrade,
      maxSlopeDeg,
      terrainHazardM,
      roadRiskM,
      roadUncertainM,
      safe,
      terrainLegs,
      roadIds: segs.length ? journeyRoadIds(allRoads, segs) : [],
      excluded
    });
  });

  return options;
}

/**
 * Deduplicate near-identical rescue options and rank STRICTLY by safety first:
 * 1) Total landslide/DEM-risk danger exposure (0 m danger always beats any hazardous route)
 * 2) Unverified road exposure
 * 3) Shortest & gentlest distance (applied ONLY when danger exposure is equal)
 */
export function selectDistinctRescueOptions(
  candidates: readonly RescueApproachOption[],
  limit = 4
): RescueApproachOption[] {
  const danger = (opt: RescueApproachOption) => opt.roadRiskM + opt.terrainHazardM;
  const distanceCost = (opt: RescueApproachOption) => opt.roadLengthM * 0.5 + opt.terrainLengthM * (1 + opt.maxGrade);

  const sorted = [...candidates].sort((a, b) => {
    if (a.safe !== b.safe) return a.safe ? -1 : 1;
    const dDiff = danger(a) - danger(b);
    if (dDiff !== 0) return dDiff;
    const uDiff = a.roadUncertainM - b.roadUncertainM;
    if (uDiff !== 0) return uDiff;
    return distanceCost(a) - distanceCost(b);
  });
  const distinct: RescueApproachOption[] = [];

  const isSimilar = (a: RescueApproachOption, b: RescueApproachOption): boolean => {
    if (a.baseId !== b.baseId) return false;
    if (a.mode !== b.mode && Math.abs(a.maxGrade - b.maxGrade) > 0.03) return false;
    const roadKeyA = a.roadIds.join(',');
    const roadKeyB = b.roadIds.join(',');
    if (roadKeyA !== roadKeyB) return false;
    const lenDiff = Math.abs(a.route.lengthKm - b.route.lengthKm) * 1000;
    if (lenDiff > 25) return false;
    const midA = a.route.points[Math.floor(a.route.points.length / 2)];
    const midB = b.route.points[Math.floor(b.route.points.length / 2)];
    return dist(midA, midB) < 20;
  };

  for (const candidate of sorted) {
    if (distinct.some((kept) => isSimilar(kept, candidate))) continue;
    distinct.push(candidate);
    if (distinct.length >= limit) break;
  }

  return distinct.map((opt, index) => ({ ...opt, rank: index + 1 }));
}

/** Build a persistent DispatchOrder from a coordinator-chosen rescue approach option. */
export function createRescueDispatchOrder(
  option: RescueApproachOption,
  target: DispatchTarget,
  at: number
): DispatchOrder | null {
  if (
    !option.safe ||
    dist(option.route.points.at(-1)!, target.point) > 0.01 ||
    dist(option.route.points[0], option.basePoint) > 0.01
  )
    return null;
  return {
    schema: 1,
    id: crypto.randomUUID(),
    at,
    target,
    teamId: dispatchTeamId,
    baseId: option.baseId,
    points: option.route.points,
    roadIds: option.roadIds,
    gapM: 0,
    terrainOnly: !option.roadIds.length,
    terrainLegs: option.terrainLegs,
    mode: option.mode,
    routeLabel: option.title
  };
}
