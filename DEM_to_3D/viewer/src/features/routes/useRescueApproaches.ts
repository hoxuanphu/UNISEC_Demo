import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FootPath, Hazard, RoadSegment } from '../../types/dear';
import type { GeometryRecord } from '../../geo/vector/types';
import type { LocalNetwork } from '../../data/localNetwork';
import { selectAnalysisTerrain } from '../../terrain/analysisTerrain';
import type { FootSearch } from '../../terrain/householdPath';
import type { DispatchTarget } from '../tracking/dispatchOrders';
import type { RescueBase } from '../tracking/rescueBase';
import type { PresenceCluster } from '../presence/residentPresence';
import { approachBarriers, collectReportedLandslidePoints } from './useHouseholdApproach';
import {
  assembleRescueOptions,
  buildLateralTerrainSpecs,
  buildPrimaryRescueSpecs,
  collectRescueJobs,
  selectDistinctRescueOptions,
  type RescueApproachOption
} from './rescueApproachRoutes';

export type RescueApproachStatus = 'idle' | 'computing' | 'ready' | 'unavailable';

const MIN_RESCUE_OPTIONS = 3;
const noClusters: readonly PresenceCluster[] = [];
const noHazards: readonly Hazard[] = [];

export function useRescueApproaches(
  network: LocalNetwork | null,
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  models: Parameters<typeof selectAnalysisTerrain>[0],
  records: GeometryRecord[],
  hazards: readonly Hazard[] = noHazards,
  clusters: readonly PresenceCluster[] = noClusters,
  crs = network?.crs
) {
  const [target, setTarget] = useState<DispatchTarget | null>(null);
  const [status, setStatus] = useState<RescueApproachStatus>('idle');
  const [options, setOptions] = useState<RescueApproachOption[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [requestVersion, setRequestVersion] = useState(0);

  const terrain = useMemo(() => selectAnalysisTerrain(models), [models]);
  const reportedLandslides = useMemo(
    () => collectReportedLandslidePoints(hazards, records, clusters, crs),
    [hazards, records, clusters, crs]
  );
  const barriers = useMemo(
    () => approachBarriers(network, records, reportedLandslides, crs),
    [network, records, reportedLandslides, crs]
  );
  const runId = useRef(0);

  const start = useCallback((nextTarget: DispatchTarget) => {
    setTarget(nextTarget);
    setOptions([]);
    setSelectedId(null);
    setStatus('computing');
    setRequestVersion((v) => v + 1);
  }, []);

  const clear = useCallback(() => {
    runId.current += 1;
    setTarget(null);
    setOptions([]);
    setSelectedId(null);
    setStatus('idle');
  }, []);

  useEffect(() => {
    if (!target || !requestVersion) return;
    const currentRun = ++runId.current;
    setOptions([]);
    setSelectedId(null);
    const tiles = terrain?.tiles ?? [];
    if (!bases.length || !tiles.length) {
      setOptions([]);
      setSelectedId(null);
      setStatus('unavailable');
      return;
    }

    const primarySpecs = buildPrimaryRescueSpecs(roads, bases, target, barriers, reportedLandslides);
    if (!primarySpecs.length) {
      setOptions([]);
      setSelectedId(null);
      setStatus('unavailable');
      return;
    }
    const primaryJobs = collectRescueJobs(primarySpecs, tiles);

    let cancelled = false;
    let worker: Worker | undefined;
    const executeJobs = (jobs: FootSearch[], onDone: (paths: Array<FootPath | null>) => void) => {
      if (!jobs.length) {
        onDone([]);
        return;
      }
      try {
        worker = new Worker(new URL('../../terrain/householdPath.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<Array<FootPath | null>>) => {
          worker?.terminate();
          worker = undefined;
          if (!cancelled && runId.current === currentRun) onDone(data);
        };
        worker.onerror = () => {
          worker?.terminate();
          worker = undefined;
          if (!cancelled && runId.current === currentRun) onDone(jobs.map(() => null));
        };
        worker.postMessage(jobs);
      } catch {
        if (!cancelled && runId.current === currentRun) onDone(jobs.map(() => null));
      }
    };

    const finish = (allOptions: RescueApproachOption[]) => {
      const picked = selectDistinctRescueOptions(allOptions, 4);
      setOptions(picked);
      setSelectedId(picked[0]?.id ?? null);
      setStatus(picked.length ? 'ready' : 'unavailable');
    };

    setStatus('computing');
    executeJobs(
      primaryJobs.map((job) => job.search),
      (primarySolved) => {
        const primaryAssembled = assembleRescueOptions(primarySpecs, primaryJobs, primarySolved, roads);
        const primaryDistinct = selectDistinctRescueOptions(primaryAssembled, 4);
        if (primaryDistinct.filter((option) => option.safe).length >= MIN_RESCUE_OPTIONS) {
          finish(primaryAssembled);
          return;
        }
        // Fewer than 3 distinct routes found: compute lateral terrain corridor alternatives around the primary line.
        const anchorOption = primaryDistinct[0];
        const anchorSpec = primarySpecs.find((s) => s.id === anchorOption?.id) ?? primarySpecs[0];
        const seedPoints = anchorOption?.route.points ?? [
          anchorSpec.base.projected,
          {
            x: (anchorSpec.base.projected.x + target.point.x) / 2,
            y: (anchorSpec.base.projected.y + target.point.y) / 2
          },
          target.point
        ];
        const lateralSpecs = buildLateralTerrainSpecs(anchorSpec, seedPoints, target);
        const lateralJobs = collectRescueJobs(lateralSpecs, tiles);
        executeJobs(
          lateralJobs.map((job) => job.search),
          (lateralSolved) => {
            const lateralAssembled = assembleRescueOptions(lateralSpecs, lateralJobs, lateralSolved, roads);
            finish([...primaryAssembled, ...lateralAssembled]);
          }
        );
      }
    );

    return () => {
      cancelled = true;
      worker?.terminate();
    };
  }, [target, requestVersion, roads, bases, terrain, barriers, reportedLandslides]);

  const selectedOption = useMemo(
    () => options.find((item) => item.id === selectedId) ?? options[0] ?? null,
    [options, selectedId]
  );

  return {
    target,
    status,
    options,
    selectedId: selectedOption?.id ?? null,
    selectedOption,
    start,
    select: setSelectedId,
    clear
  };
}
