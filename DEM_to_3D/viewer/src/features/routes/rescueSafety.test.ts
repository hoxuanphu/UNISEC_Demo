import { describe, it, expect } from 'vitest';
import type { RoadSegment } from '../../types/dear';
import { landslidePointBarriers } from '../../domain/roads/hybridRoutePlan';
import { householdPath } from '../../terrain/householdPath';
import { validateMetadata } from '../../terrain/validation';
import source from '../../../public/terrain/che_tao_v2_tex.terrain.json';
import { rescueBases, rescueScope } from '../tracking/rescueBase';
import { dispatchPosition, dispatchOrderRoute, restoreDispatch } from '../tracking/dispatchOrders';
import { SIMULATION_RESCUE_THRESHOLDS } from '../../contracts/dispatch';
import { validateDispatchSafety } from '../../domain/rescue/rescueSafety';
import {
  assembleRescueOptions,
  buildPrimaryRescueSpecs,
  collectRescueJobs,
  createRescueDispatchOrder
} from '../../domain/rescue/rescueApproach';
const p = (x: number) => ({ x, y: 100 });
const base = { id: 's1', name: ['A', 'A'] as [string, string], projected: p(20) };
const target = { id: 'household:test', name: ['B', 'B'] as [string, string], point: p(180) };
const meta = validateMetadata(source);
const metadata = {
  ...meta,
  grid: { ...meta.grid, shape: [21, 21] as [number, number] },
  grid_transform: { ...meta.grid_transform, a: 10, e: -10, c: -5, f: 205 }
};
const flat = [{ metadata, grid: new Float32Array(441).fill(200) }];
const road = (id: string, x1: number, x2: number, status: RoadSegment['status'] = 'open'): RoadSegment => ({
  id,
  cls: 'track',
  name: [id, id],
  status,
  len: (x2 - x1) / 1000,
  points: [p(x1), p(x2)]
});
function plan(roads: RoadSegment[], tiles = flat) {
  const specs = buildPrimaryRescueSpecs(roads, [base], target, []);
  const jobs = collectRescueJobs(specs, tiles);
  return assembleRescueOptions(
    specs,
    jobs,
    jobs.map((j) => householdPath(j.search)),
    roads
  )[0];
}
describe('rescue safety', () => {
  it('does not enter a reported slide containing the destination', () => {
    expect(
      householdPath({ start: p(20), end: p(180), tiles: flat, barriers: landslidePointBarriers([p(170)]) })
    ).toBeNull();
  });
  it('does not certify an unverified road', () => {
    const option = plan([road('U', 20, 180, 'uncertain')]);
    expect(option.roadUncertainM).toBeCloseTo(160);
    expect(option.safe).toBe(false);
  });
  it('rejects an unavoidable steep corridor at dispatch', () => {
    const o = plan([], [{ metadata, grid: Float32Array.from({ length: 441 }, (_, i) => 200 + 10 * (i % 21)) }]);
    expect(o.terrainHazardM).toBeGreaterThan(0);
    expect(createRescueDispatchOrder(o, target, 1)).toBeNull();
  });
  it('retains the middle terrain leg through reload, movement, mapping and recall', () => {
    const roads = [road('A', 20, 80), road('B', 120, 180)];
    const o = plan(roads);
    const order = restoreDispatch(JSON.parse(JSON.stringify(createRescueDispatchOrder(o, target, 1000))), roads, [
      base
    ])!;
    expect(dispatchOrderRoute(order, roads)?.points).toEqual(o.route.points);
    expect(dispatchPosition(order, roads, 1e6)?.point).toEqual(target.point);
    expect(dispatchPosition({ ...order, recalledAt: 1e6 }, roads, 2e6)?.point).toEqual(base.projected);
    expect(restoreDispatch(order, [roads[0], { ...roads[1], status: 'blocked' }], [base])).toBeNull();
  });
  it('maintains the full buffer between polygon vertices and rechecks terrain orders against new reports', () => {
    const order = createRescueDispatchOrder(plan([]), target, 1);
    const barriers = landslidePointBarriers([
      { x: 180 + 54 * Math.cos(Math.PI / 8), y: 100 + 54 * Math.sin(Math.PI / 8) }
    ]);
    expect(restoreDispatch(order, [], [base], barriers)).toBeNull();
  });
  it('never lets a DEM bypass cross an explicitly closed road with no mapped polygon', () => {
    const cut = {
      ...road('cut', 0, 200, 'blocked'),
      points: [
        { x: 100, y: -1 },
        { x: 100, y: 201 }
      ]
    };
    const specs = buildPrimaryRescueSpecs([cut], [base], target, []);
    const jobs = collectRescueJobs(specs, flat);
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.map((job) => householdPath(job.search)).every((path) => path === null)).toBe(true);
  });
  it('invalidates an existing terrain-only order when a conflicting road is reported', () => {
    const order = createRescueDispatchOrder(plan([]), target, 1);
    for (const r of [
      road('closed', 20, 180, 'blocked'),
      road('unknown', 20, 180, 'uncertain'),
      { ...road('risk', 20, 180), landslide: 'risk' as const }
    ]) {
      expect(restoreDispatch(order, [r], [base])).toBeNull();
    }
  });
  it('stops a mapped order if a newly reported crossing cuts the route', () => {
    const roads = [road('main', 20, 180)];
    const order = createRescueDispatchOrder(plan(roads), target, 1);
    expect(order).not.toBeNull();
    const cut = {
      ...road('cut', 0, 200, 'blocked'),
      points: [
        { x: 100, y: 0 },
        { x: 100, y: 200 }
      ]
    };
    expect(restoreDispatch(order, [...roads, cut], [base])).toBeNull();
  });
  it('rechecks every alternative, removes stale choices and refuses a different target', () => {
    const route = createRescueDispatchOrder(plan([]), target, 100)!;
    const pending = {
      ...route,
      phase: 'pending',
      alternatives: [
        { ...route, id: 'valid' },
        { ...route, id: 'different', target: { ...target, id: 'other' } },
        { ...route, id: 'unsafe', terrainLegs: route.terrainLegs!.map((l) => ({ ...l, hazardLengthM: 2 })) }
      ]
    };
    expect(restoreDispatch(pending, [], [base])?.alternatives?.map((o) => o.id)).toEqual(['valid']);
  });
  it('permits a roadless dataset but waits for any declared road layer', () => {
    const sites = [
      {
        ...base,
        kind: 'staging' as const,
        assessment: 'assessed' as const,
        observedAt: '',
        source: ['', ''] as [string, string]
      }
    ];
    expect(rescueScope(sites, null, false, 'incident-1')).toEqual({ key: 'terrain:incident-1', bases: [base] });
    expect(rescueScope(sites, null, true, 'incident-1')).toEqual({ key: '', bases: [] });
  });
  it('keeps assessed staging sites when the road network is empty', () => {
    expect(
      rescueBases([{ ...base, kind: 'staging', assessment: 'assessed', observedAt: '', source: ['', ''] }], [])
    ).toEqual([base]);
  });
  it('refuses a start point inside an exclusion barrier and rechecks start/end barriers on restore', () => {
    const startBarrier = landslidePointBarriers([p(20)]);
    expect(householdPath({ start: p(20), end: p(180), tiles: flat, barriers: startBarrier })).toBeNull();
    const order = createRescueDispatchOrder(plan([]), target, 1)!;
    expect(validateDispatchSafety(order, [], [base], startBarrier)).toBeNull();
    expect(validateDispatchSafety(order, [], [base], landslidePointBarriers([p(180)]))).toBeNull();
  });
  it('forbids vehicle mode from entering any foot terrain leg', () => {
    const roads = [road('A', 20, 80), road('B', 120, 180)];
    const footOption = plan(roads);
    expect(footOption.safe).toBe(true);
    expect(footOption.terrainLegs).toHaveLength(1);
    expect(footOption.terrainLegs[0].from).toBeGreaterThan(0);
    expect(footOption.terrainLegs[0].to).toBeLessThan(footOption.route.points.length - 1);

    const specs = buildPrimaryRescueSpecs(roads, [base], target, []);
    const vehicleSpec = specs.find((s) => s.mode === 'vehicle')!;
    const vehicleJobs = collectRescueJobs([vehicleSpec], flat);
    const vehicleOpt = assembleRescueOptions(
      [vehicleSpec],
      vehicleJobs,
      vehicleJobs.map((j) => householdPath(j.search)),
      roads
    )[0];
    expect(vehicleOpt.terrainLengthM).toBeGreaterThan(0);
    expect(vehicleOpt.safe).toBe(false);
    expect(createRescueDispatchOrder(vehicleOpt, target, 1)).toBeNull();

    const footOrder = createRescueDispatchOrder(footOption, target, 1)!;
    expect(validateDispatchSafety({ ...footOrder, mode: 'vehicle' }, roads, [base])).toBeNull();
  });
  it('preserves valid v1 road orders and requires replanning for legacy orders lacking terrain evidence', () => {
    const roads = [road('main', 20, 180)];
    const v1RoadOrder = {
      schema: 1 as const,
      id: 'v1-road',
      at: 1000,
      target,
      teamId: 'CH-05',
      baseId: base.id,
      points: [p(20), p(180)],
      roadIds: ['main'],
      gapM: 0
    };
    expect(validateDispatchSafety(v1RoadOrder, roads, [base])).toEqual(v1RoadOrder);
    expect(
      validateDispatchSafety({ ...v1RoadOrder, approachPoints: [p(180), { x: 190, y: 100 }] }, roads, [base])
    ).toBeNull();
    expect(validateDispatchSafety({ ...v1RoadOrder, roadIds: [], terrainOnly: true }, roads, [base])).toBeNull();
    expect(SIMULATION_RESCUE_THRESHOLDS).toEqual({
      reportedLandslideBufferM: 55,
      maxSafeDemSlopeDeg: 30
    });
  });
});
