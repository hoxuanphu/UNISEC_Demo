import { describe, expect, it } from 'vitest';
import type { RoadSegment } from '../../types/dear';
import type { JourneySelection } from './journeyAnalysis';
import { normalizeTravelMode, planHybridJourney } from './hybridRoutePlan';

const p = (x: number, y = 0) => ({ x, y });
const sel = (x: number, y = 0, source = 'map'): JourneySelection => ({ origin: p(x, y), source });
const road = (
  id: string,
  points: Array<{ x: number; y: number }>,
  status: RoadSegment['status'] = 'open',
  cls: RoadSegment['cls'] = 'secondary',
  extra: Partial<RoadSegment> = {}
): RoadSegment => ({
  id,
  points,
  status,
  cls,
  len: 1,
  name: [id, id],
  ...extra
});

describe('hybrid road + terrain routing planner', () => {
  it('uses pure intact road with zero terrain gaps when unblocked road connects stops', () => {
    const roads = [road('R1', [p(0), p(500)]), road('R2', [p(500), p(1000)])];
    const plan = planHybridJourney(roads, [sel(10), sel(990)], 'vehicle', true, []);
    expect(plan.kind).toBe('ready');
    expect(plan.legs).toHaveLength(1);
    expect(plan.legs[0].pieces).toHaveLength(1);
    expect(plan.legs[0].pieces[0].kind).toBe('road');
    expect(plan.terrainCoveredStops).toEqual([]);
  });

  it('uses intact roads up to a blocked cut, inserts a terrain bridge across the gap, and resumes intact road', () => {
    const roads = [road('A', [p(0), p(400)]), road('CUT', [p(400), p(550)], 'blocked'), road('B', [p(550), p(1000)])];
    const plan = planHybridJourney(roads, [sel(20), sel(980)], 'vehicle', true, []);
    expect(plan.kind).toBe('ready');
    const pieces = plan.legs[0].pieces;
    expect(pieces.map((item) => item.kind)).toEqual(['road', 'terrain', 'road']);
    if (pieces[1].kind === 'terrain') {
      expect(pieces[1].gap.kind).toBe('bridge');
      expect(pieces[1].gap.from).toEqual(p(400));
      expect(pieces[1].gap.to).toEqual(p(550));
    }
    expect(plan.legs[0].directFallback).toEqual({ from: p(20), to: p(980), kind: 'direct' });
  });

  it('follows intact road as close as possible to an off-road destination then creates a terrain approach', () => {
    const roads = [road('R1', [p(0), p(1000)])];
    const plan = planHybridJourney(roads, [sel(50), sel(1250, 200)], 'foot', true, []);
    expect(plan.kind).toBe('ready');
    const pieces = plan.legs[0].pieces;
    expect(pieces.map((item) => item.kind)).toEqual(['road', 'terrain']);
    if (pieces[1].kind === 'terrain') {
      expect(pieces[1].gap.from).toEqual(p(1000));
      expect(pieces[1].gap.to).toEqual(p(1250, 200));
    }
    expect(plan.terrainCoveredStops).toEqual([1]);
  });

  it('routes directly over terrain when stops are in roadless ground or close together far off-road', () => {
    const noRoads = planHybridJourney([], [sel(0, 0), sel(400, 300)], 'foot', true, []);
    expect(noRoads.kind).toBe('ready');
    expect(noRoads.legs[0].pieces).toHaveLength(1);
    expect(noRoads.legs[0].pieces[0].kind).toBe('terrain');

    // Road is 600 m away, while A and B are only 150 m apart off-road -> go directly via terrain.
    const farRoad = [road('R', [p(0, 600), p(1000, 600)])];
    const closeOffRoad = planHybridJourney(farRoad, [sel(200, 0), sel(350, 0)], 'foot', true, []);
    expect(closeOffRoad.legs[0].pieces).toHaveLength(1);
    expect(closeOffRoad.legs[0].pieces[0].kind).toBe('terrain');
    expect(closeOffRoad.terrainCoveredStops).toEqual([0, 1]);
  });

  it('handles 3+ stops mixing intact roads, cuts, and off-road points', () => {
    const roads = [road('A', [p(0), p(400)]), road('CUT', [p(400), p(500)], 'blocked'), road('B', [p(500), p(900)])];
    const plan = planHybridJourney(roads, [sel(20), sel(850), sel(1100, 150)], 'foot', true, []);
    expect(plan.kind).toBe('ready');
    expect(plan.legs).toHaveLength(2);
    expect(plan.legs[0].pieces.map((item) => item.kind)).toEqual(['road', 'terrain', 'road']);
    expect(plan.legs[1].pieces.map((item) => item.kind)).toEqual(['road', 'terrain']);
  });

  it('differentiates vehicle mode (primary roads over track) from foot mode (minimising landslide risk)', () => {
    const roads = [
      road('short-track', [p(0), p(500)], 'open', 'track', { landslide: 'risk' }),
      road('main-road', [p(0), p(0, 300), p(500, 300), p(500)], 'open', 'primary')
    ];
    const vehicle = planHybridJourney(roads, [sel(0), sel(500)], 'vehicle', true, []);
    const foot = planHybridJourney(roads, [sel(0), sel(500)], 'foot', true, []);
    const firstRoadId = (plan: ReturnType<typeof planHybridJourney>) => {
      const piece = plan.legs[0].pieces[0];
      if (piece.kind !== 'road') return null;
      return piece.route.segs[0].sourceRoadId ?? piece.route.segs[0].id;
    };
    expect(firstRoadId(vehicle)).toBe('main-road');
    expect(firstRoadId(foot)).toBe('main-road');

    // When the track is safe and shorter, foot takes the track while vehicle stays on primary road.
    const safeTrackRoads = [
      road('safe-track', [p(0), p(500)], 'open', 'track'),
      road('main-road', [p(0), p(0, 200), p(500, 200), p(500)], 'open', 'primary')
    ];
    const vehicleOnSafe = planHybridJourney(safeTrackRoads, [sel(0), sel(500)], 'vehicle', true, []);
    const footOnSafe = planHybridJourney(safeTrackRoads, [sel(0), sel(500)], 'foot', true, []);
    expect(firstRoadId(vehicleOnSafe)).toBe('main-road');
    expect(firstRoadId(footOnSafe)).toBe('safe-track');

    expect(normalizeTravelMode('vehicle')).toBe('vehicle');
    expect(normalizeTravelMode('conditions')).toBe('vehicle');
    expect(normalizeTravelMode('foot')).toBe('foot');
    expect(normalizeTravelMode('rescue-foot')).toBe('foot');
  });

  it('strictly avoids landslide-risk roads and reported landslide coordinates even when the safe detour is much longer', () => {
    const roads = [
      road('short-risk', [p(0), p(200)], 'open', 'primary', { landslide: 'risk' }),
      road('long-safe', [p(0), p(0, 400), p(200, 400), p(200)], 'open', 'primary')
    ];
    // Safe detour is 5x longer (1000 m vs 200 m), yet safety strictly overrides shortest distance.
    const vehicle = planHybridJourney(roads, [sel(0), sel(200)], 'vehicle', true, []);
    const foot = planHybridJourney(roads, [sel(0), sel(200)], 'foot', true, []);
    const chosenId = (plan: ReturnType<typeof planHybridJourney>) => {
      const piece = plan.legs[0].pieces[0];
      return piece.kind === 'road' ? (piece.route.segs[0].sourceRoadId ?? piece.route.segs[0].id) : null;
    };
    expect(chosenId(vehicle)).toBe('long-safe');
    expect(chosenId(foot)).toBe('long-safe');

    // A reported landslide coordinate on an otherwise open road blocks it and forces the safe detour.
    const openRoads = [
      road('direct-open', [p(0), p(200)], 'open', 'primary'),
      road('detour-open', [p(0), p(0, 300), p(200, 300), p(200)], 'open', 'primary')
    ];
    const avoidingReport = planHybridJourney(openRoads, [sel(0), sel(200)], 'vehicle', true, [], undefined, 35, [
      { x: 100, y: 10 }
    ]);
    expect(chosenId(avoidingReport)).toBe('detour-open');
  });

  it('keeps named local/site/community places on mapped roads when anchored while still using terrain approaches for households and free map picks', () => {
    const roads = [road('R1', [p(0), p(1000)])];
    const namedPlan = planHybridJourney(
      roads,
      [sel(50, 60, 'local:place-a'), sel(950, 50, 'community:CT')],
      'vehicle',
      true,
      []
    );
    expect(namedPlan.kind).toBe('ready');
    expect(namedPlan.legs[0].pieces.map((item) => item.kind)).toEqual(['road']);
    expect(namedPlan.terrainCoveredStops).toEqual([]);

    const householdPlan = planHybridJourney(
      roads,
      [sel(50, 0, 'local:place-a'), sel(950, 20, 'household:HH-01')],
      'foot',
      true,
      []
    );
    expect(householdPlan.legs[0].pieces.map((item) => item.kind)).toEqual(['road', 'terrain']);
    expect(householdPlan.terrainCoveredStops).toEqual([1]);

    const freePickPlan = planHybridJourney(roads, [sel(50, 0, 'map'), sel(950, 60, 'map')], 'foot', true, []);
    expect(freePickPlan.legs[0].pieces.map((item) => item.kind)).toEqual(['road', 'terrain']);
    expect(freePickPlan.terrainCoveredStops).toEqual([1]);
  });
});
