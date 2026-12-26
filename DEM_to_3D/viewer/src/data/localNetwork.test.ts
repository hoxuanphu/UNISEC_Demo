import { describe, it, expect } from 'vitest';
import data from '../../public/scenarios/che-tao/local-network.json';
import source from '../../public/scenarios/che-tao/local-network.source.json';
import incident from '../../public/scenarios/che-tao/v0.3/incident.json';
import { validateIncidentPacket } from './incidentPacket';
import { validateLocalNetwork } from './localNetwork';
import { analyseRoadJourney } from '../domain/roads/journeyAnalysis';
import { roadGeographic, roadProjected } from '../geo/projection';
const network = validateLocalNetwork(data);
const select = (name: string) => {
  const p = network.places.find((p) => p.name === name)!;
  return { origin: p.projected, source: p.id, label: name };
};
describe('prepared Chế Tạo demo network', () => {
  it('keeps local source coordinates, provenance and explicit demo semantics', () => {
    expect(source.sourceRoads).toHaveLength(21);
    expect(source.source).toEqual(network.source);
    expect(network.closures.map((closure) => closure.id)).toEqual(['closure-18']);
    expect(network.roads).toHaveLength(42);
    expect(network.topology.excluded).toContainEqual({ placemarkIndex: 67, reason: 'outside-che-tao-aoi' });
    expect(network.source.observedAt).toBeNull();
    expect(network.topology.crossingsConnected).toBe(false);
    for (const place of network.places) {
      const geo = roadGeographic(place.projected);
      expect(geo.longitude).toBeCloseTo(place.longitude, 7);
      expect(geo.latitude).toBeCloseTo(place.latitude, 7);
    }
  });
  it.each([
    ['Village A', 'Village B'],
    ['Village A', 'Village C'],
    ['Village B', 'Village C']
  ])('routes %s to %s without creating access roads', (a, b) => {
    const result = analyseRoadJourney(network.roads, select(a), select(b), true, 250);
    expect(result.kind).toBe('route');
    expect(result.route!.segs.some((s) => s.status === 'blocked')).toBe(false);
    expect(result.route!.lengthKm).toBeGreaterThan(0.2);
    expect(result.start!.anchor!.distance).toBeGreaterThan(30);
    expect(result.end!.anchor!.distance).toBeGreaterThan(30);
    expect(result.route!.points[0]).toEqual(result.start!.anchor!.point);
    expect(result.route!.points.at(-1)).toEqual(result.end!.anchor!.point);
    for (let i = 1; i < result.route!.segs.length; i++)
      expect(result.route!.segs[i].points[0]).toEqual(result.route!.segs[i - 1].points.at(-1));
  });
  it.each(['distance', 'conditions', 'rescue-foot'] as const)(
    'keeps the helipad in its source graph when %s routes share the same map',
    (preference) => {
      const main = validateIncidentPacket(incident).roads;
      const roads = [...main, ...network.roads];
      const helipad = network.places.find((place) => place.kind === 'hlz')!;
      const ids = network.roads.map((road) => road.id);
      const start = { origin: helipad.projected, source: `local:${helipad.id}`, roadIds: ids };
      // The unrelated corridor really is closer here. Scope, not a made-up
      // junction or a different point, determines the correct network.
      expect(
        analyseRoadJourney(roads, { ...start, roadIds: undefined }, select('Village A'), true, 250, preference).kind
      ).toBe('disconnected');
      for (const name of ['Village A', 'Village B', 'Village C']) {
        const end = { ...select(name), roadIds: ids };
        for (const [a, b] of [
          [start, end],
          [end, start]
        ]) {
          const result = analyseRoadJourney(roads, a, b, true, 250, preference);
          expect(result.kind).toBe('route');
          expect(result.route!.segs.every((road) => road.id.startsWith('local-') && road.status !== 'blocked')).toBe(
            true
          );
          expect(result.start!.origin).toEqual(a.origin);
          expect(result.end!.origin).toEqual(b.origin);
          for (let i = 1; i < result.route!.segs.length; i++)
            expect(result.route!.segs[i].points[0]).toEqual(result.route!.segs[i - 1].points.at(-1));
        }
      }
    }
  );
  it('takes a real longer detour when the red road is excluded', () => {
    const a = select('Village B'),
      b = select('Village C');
    const baseline = analyseRoadJourney(network.roads, a, b, false, 250).route!;
    const detour = analyseRoadJourney(network.roads, a, b, true, 250).route!;
    expect(baseline.status).toBe('blocked');
    expect(detour.status).not.toBe('blocked');
    expect(detour.lengthKm).toBeGreaterThan(baseline.lengthKm);
    expect(network.roads.some((r) => r.status === 'blocked')).toBe(true);
  });
  it('rejects remote endpoints instead of fabricating a traversable connector', () => {
    const result = analyseRoadJourney(
      network.roads,
      select('Village A'),
      { origin: roadProjected(21.67983458, 104.09050835), source: 'map' },
      true,
      250
    );
    expect(result.kind).toBe('endpoint-unavailable');
    expect(result.route).toBeNull();
  });
  it('supports schema v2 networks in EPSG:32649 and rejects CRS mismatch against manifest', () => {
    const v2 = { ...structuredClone(data), schemaVersion: 2 as const, crs: 'EPSG:32649' };
    expect(validateLocalNetwork(v2, 'EPSG:32649').crs).toBe('EPSG:32649');
    expect(() => validateLocalNetwork(v2, 'EPSG:32648')).toThrow(/CRS|network/i);
    expect(() => validateLocalNetwork({ ...v2, crs: 'EPSG:4326' })).toThrow();
    expect(() => validateLocalNetwork(data, 'EPSG:32649')).toThrow(/CRS|network/i);
  });
});
