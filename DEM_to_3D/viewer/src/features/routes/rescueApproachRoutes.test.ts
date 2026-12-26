import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import localData from '../../../public/scenarios/che-tao/local-network.json';
import incidentData from '../../../public/scenarios/che-tao/v0.3/incident.json';
import presenceData from '../../../public/scenarios/che-tao/resident-presence.json';
import cheTaoMetaSource from '../../../public/terrain/che_tao_v2_tex.terrain.json';
import { validateLocalNetwork } from '../../data/localNetwork';
import { validateIncidentPacket } from '../../data/incidentPacket';
import { validateMetadata } from '../../terrain/validation';
import { householdPath } from '../../terrain/householdPath';
import { roadProjected } from '../../geo/projection';
import { rescueBases } from '../tracking/rescueBase';
import { dispatchPosition, restoreDispatch } from '../tracking/dispatchOrders';
import { approachBarriers, collectReportedLandslidePoints } from './useHouseholdApproach';
import {
  assembleRescueOptions,
  buildLateralTerrainSpecs,
  buildPrimaryRescueSpecs,
  collectRescueJobs,
  createRescueDispatchOrder,
  selectDistinctRescueOptions
} from './rescueApproachRoutes';

describe('automatic multi-route rescue planning via Feature 3', () => {
  const network = validateLocalNetwork(localData);
  const packet = validateIncidentPacket(incidentData);
  const bases = rescueBases(packet.responseSites ?? [], network.roads);
  const cheTaoMeta = validateMetadata(cheTaoMetaSource);
  const gridBuf = readFileSync(new URL('../../../public/terrain/che_tao_v2_tex.grid.bin', import.meta.url));
  const cheTaoGrid = new Float32Array(gridBuf.buffer, gridBuf.byteOffset, gridBuf.byteLength / 4);
  const tiles = [{ metadata: cheTaoMeta, grid: cheTaoGrid }];
  const reportedLandslides = collectReportedLandslidePoints(packet.hazards, [], presenceData.clusters);
  const barriers = approachBarriers(network, [], reportedLandslides);

  it('finds at least 3 distinct safety-ranked hybrid routes for isolated households HH-01 and HH-03 (Lán ruộng phía nam Bản C)', () => {
    for (const id of ['HH-01', 'HH-03']) {
      const hh = presenceData.clusters.find((c) => c.id === id)!;
      const target = {
        id: `household:${hh.id}`,
        name: hh.name as [string, string],
        point: roadProjected(hh.latitude, hh.longitude)
      };
      const specs = buildPrimaryRescueSpecs(network.roads, bases, target, barriers, reportedLandslides);
      const jobs = collectRescueJobs(specs, tiles);
      const solved = jobs.map((job) => householdPath(job.search));
      const assembled = assembleRescueOptions(specs, jobs, solved, network.roads);
      const primary = selectDistinctRescueOptions(assembled, 4);
      const seed = primary[0];
      const lateral = buildLateralTerrainSpecs(
        specs.find((s) => s.id === seed.id)!,
        seed.route.points,
        target
      );
      const extra = collectRescueJobs(lateral, tiles);
      const distinct = selectDistinctRescueOptions(
        [
          ...assembled,
          ...assembleRescueOptions(
            lateral,
            extra,
            extra.map((job) => householdPath(job.search)),
            network.roads
          )
        ],
        4
      );
      expect(distinct.filter((option) => option.safe).length).toBeGreaterThanOrEqual(3);
      for (const option of distinct) {
        const order = createRescueDispatchOrder(option, target, 1000);
        if (option.safe) expect(restoreDispatch(order, network.roads, bases, barriers)).not.toBeNull();
        else expect(order).toBeNull();
      }

      expect(distinct.length).toBeGreaterThanOrEqual(3);
      expect(distinct.map((opt) => opt.rank)).toEqual(distinct.map((_, i) => i + 1));
      // Options must be strictly ordered by safety (total danger non-decreasing).
      for (let i = 1; i < distinct.length; i++) {
        const prevDanger = distinct[i - 1].roadRiskM + distinct[i - 1].terrainHazardM;
        const currDanger = distinct[i].roadRiskM + distinct[i].terrainHazardM;
        expect(currDanger + 1).toBeGreaterThanOrEqual(prevDanger);
      }
      for (const opt of distinct) {
        expect(opt.route.points.length).toBeGreaterThan(2);
        const end = opt.route.points.at(-1)!;
        expect(Math.hypot(end.x - target.point.x, end.y - target.point.y)).toBeLessThan(2);
      }

      if (id === 'HH-01') {
        const order = createRescueDispatchOrder(distinct[0], target, 1000);
        const restored = restoreDispatch(order, network.roads, bases);
        expect(restored).not.toBeNull();
        const arrived = dispatchPosition(restored!, network.roads, 10_000_000);
        expect(arrived).not.toBeNull();
        expect(arrived!.state).toBe('assisting');
        expect(Math.hypot(arrived!.point.x - target.point.x, arrived!.point.y - target.point.y)).toBeLessThan(2);
      }
    }
  });

  it('still finds at least 3 distinct routes via lateral terrain corridors when only 1 base exists and no roads connect', () => {
    const metadata = {
      ...cheTaoMeta,
      grid: { ...cheTaoMeta.grid, shape: [25, 25] as [number, number] },
      grid_transform: { ...cheTaoMeta.grid_transform, a: 20, e: -20, c: -10, f: 490 }
    };
    const flatTiles = [{ metadata, grid: new Float32Array(25 * 25).fill(300) }];
    const singleBase = [{ id: 'B1', name: ['Tập kết 1', 'Base 1'] as [string, string], projected: { x: 40, y: 240 } }];
    const target = {
      id: 'household:isolated',
      name: ['Hộ cô lập', 'Isolated home'] as [string, string],
      point: { x: 420, y: 240 }
    };
    const primarySpecs = buildPrimaryRescueSpecs([], singleBase, target, []);
    const primaryJobs = collectRescueJobs(primarySpecs, flatTiles);
    const primarySolved = primaryJobs.map((job) => householdPath(job.search));
    const primaryAssembled = assembleRescueOptions(primarySpecs, primaryJobs, primarySolved, []);
    const primaryDistinct = selectDistinctRescueOptions(primaryAssembled, 4);

    const lateralSpecs = buildLateralTerrainSpecs(primarySpecs[0], primaryDistinct[0].route.points, target);
    const lateralJobs = collectRescueJobs(lateralSpecs, flatTiles);
    const lateralSolved = lateralJobs.map((job) => householdPath(job.search));
    const lateralAssembled = assembleRescueOptions(lateralSpecs, lateralJobs, lateralSolved, []);

    const combined = selectDistinctRescueOptions([...primaryAssembled, ...lateralAssembled], 4);
    expect(combined.length).toBeGreaterThanOrEqual(3);

    const terrainOrder = createRescueDispatchOrder(combined[0], target, 1000);
    expect(terrainOrder?.terrainOnly).toBe(true);
    expect(restoreDispatch(terrainOrder, [], singleBase)).not.toBeNull();
    expect(dispatchPosition(terrainOrder!, [], 10_000_000)?.state).toBe('assisting');
  });
});
