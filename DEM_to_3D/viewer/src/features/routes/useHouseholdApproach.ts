import { useEffect, useMemo, useState } from 'react';
import type { ScenarioRoute } from '../../types/dear';
import type { GeometryRecord } from '../../geo/vector/types';
import { selectAnalysisTerrain } from '../../terrain/analysisTerrain';
import { withinArea } from '../../geo/areaGeometry';
import type { FootBarrier, FootPath, FootSearch } from '../../terrain/householdPath';
import type { LocalNetwork } from '../../data/localNetwork';
import { localConditionAreas } from '../../domain/roads/localRoadConditions';
import { roadProjected } from '../../geo/projection';
import type { useRoadJourney } from './useRoadJourney';

export function approachBarriers(network: LocalNetwork | null, records: GeometryRecord[]): FootBarrier[] {
  const project = (ring: number[][]) => ring.map(([lon, lat]) => roadProjected(lat, lon));
  return [
    ...(network?.areas ?? []).map((area) => ({ ring: project(area.coordinates) })),
    ...localConditionAreas(records).map((area) => ({
      ring: project(area.coordinates),
      holes: area.holes?.map(project)
    }))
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

type Request = { side: 'start' | 'end'; search: FootSearch };
type Result = { requests: Request[]; paths: Array<FootPath | null> };

/** Derive an ephemeral walking leg for either direction. Never persist an
 * inferred path as a road, or attach a stale worker result to another family. */
export function useHouseholdApproach(
  { open, route, start, end }: ReturnType<typeof useRoadJourney>,
  models: Parameters<typeof selectAnalysisTerrain>[0],
  network: LocalNetwork | null,
  records: GeometryRecord[]
): ScenarioRoute | null {
  const requests = useMemo<Request[]>(() => {
    if (
      !open ||
      !route ||
      route.status === 'blocked' ||
      !route.points.length ||
      ![start, end].some((p) => p?.source.startsWith('household:'))
    )
      return [];
    const tiles = selectAnalysisTerrain(models)?.tiles ?? [];
    const barriers = approachBarriers(network, records);
    const result: Request[] = [];
    for (const side of ['start', 'end'] as const) {
      const endpoint = side === 'start' ? start : end;
      if (!endpoint?.source.startsWith('household:')) continue;
      const road = side === 'start' ? route.points[0] : route.points.at(-1)!;
      const home = endpoint.origin;
      if (Math.hypot(road.x - home.x, road.y - home.y) < 0.01) continue;
      result.push({
        side,
        search: { start: side === 'start' ? home : road, end: side === 'start' ? road : home, tiles, barriers }
      });
    }
    return result;
  }, [open, route, start, end, models, network, records]);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (!requests.length) {
      setResult(null);
      return;
    }
    let worker: Worker | undefined;
    const fail = () => {
      worker?.terminate();
      setResult({ requests, paths: requests.map(() => null) });
    };
    try {
      worker = new Worker(new URL('../../terrain/householdPath.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<Result['paths']>) => {
        worker?.terminate();
        setResult({ requests, paths: data });
      };
      worker.onerror = fail;
      worker.postMessage(requests.map((item) => item.search));
    } catch {
      fail();
    }
    return () => worker?.terminate();
  }, [requests]);
  return useMemo(() => {
    if (!route || !requests.length) return route;
    const approaches = requests.map(({ side }, i) => ({
      side,
      path: result?.requests === requests ? result.paths[i] : undefined
    }));
    const points = [...route.points];
    let lengthKm = route.lengthKm;
    for (const { side, path } of approaches) {
      if (!path) continue;
      if (side === 'start') points.unshift(...path.points.slice(0, -1));
      else points.push(...path.points.slice(1));
      lengthKm += path.lengthM / 1000;
    }
    return { ...route, points, lengthKm, approaches };
  }, [route, requests, result]);
}
