import { describe, expect, it } from 'vitest';
import { roadProjected } from '../../geo/projection';
import { restoreGeometryRecords } from '../geodata/geometrySession';
import type { ScenarioRoute } from '../../types/dear';
import {
  createSavedRouteRecord,
  savedRouteKey,
  savedRouteOf,
  savedRouteProjectedPoints,
  savedRouteRecords,
  savedRouteToSelections
} from './savedRoutes';

describe('saved routes', () => {
  const p1 = roadProjected(21.775, 104.04);
  const p2 = roadProjected(21.776, 104.045);
  const p3 = roadProjected(21.779, 104.049);
  const route: ScenarioRoute = {
    id: 'hybrid:foot:test',
    communityId: '',
    type: 'candidate',
    name: ['Tuyến đường & địa hình', 'Road & terrain route'],
    points: [p1, p2, p3],
    segs: [],
    status: 'open',
    lengthKm: 1.25,
    approaches: [
      { side: 'bridge', path: { points: [p1, p2, p3], lengthM: 450, ascentM: 84, descentM: 22, maxGrade: 0.14 } }
    ]
  };

  it('creates a valid LineString record that survives storage restoration and records road/terrain lengths', () => {
    const record = createSavedRouteRecord({
      name: '  Tuyến A - B - C  ',
      route,
      stops: [
        { origin: p1, source: 'map', label: 'Điểm A' },
        { origin: p2, source: 'map' },
        { origin: p3, source: 'local:place-1', label: 'Bản C' }
      ],
      mode: 'foot',
      avoidBlocked: true,
      sourceName: 'Đường đi đã lưu'
    })!;
    expect(record).not.toBeNull();
    expect(record.name).toBe('Tuyến A - B - C');

    const restored = restoreGeometryRecords([JSON.parse(JSON.stringify(record))]);
    expect(restored).toHaveLength(1);
    expect(savedRouteRecords(restored)).toHaveLength(1);

    const meta = savedRouteOf(restored[0])!;
    expect(meta).not.toBeNull();
    expect(meta.version).toBe(1);
    expect(meta.mode).toBe('foot');
    expect(meta.avoidBlocked).toBe(true);
    expect(meta.lengthM).toBe(1250);
    expect(meta.roadLengthM).toBe(800);
    expect(meta.terrainLengthM).toBe(450);
    expect(meta.ascentM).toBe(84);
    expect(meta.descentM).toBe(22);
    expect(meta.maxGrade).toBeCloseTo(0.14);
    expect(meta.stops).toHaveLength(3);
    expect(meta.stops[2].label).toBe('Bản C');

    const selections = savedRouteToSelections(meta);
    expect(selections).toHaveLength(3);
    expect(Math.hypot(selections[0].origin.x - p1.x, selections[0].origin.y - p1.y)).toBeLessThan(0.5);
    expect(Math.hypot(selections[2].origin.x - p3.x, selections[2].origin.y - p3.y)).toBeLessThan(0.5);

    const projected = savedRouteProjectedPoints(restored[0]);
    expect(projected).toHaveLength(3);
    expect(Math.hypot(projected[1].x - p2.x, projected[1].y - p2.y)).toBeLessThan(0.5);
  });

  it('migrates legacy saved route modes into vehicle or foot and rejects non-route records', () => {
    const legacy = (mode: string) => ({
      id: 'legacy-' + mode,
      name: 'Legacy',
      role: 'reference' as const,
      visible: true,
      source: { name: 'Saved', format: 'drawing' as const, importedAt: new Date().toISOString() },
      feature: {
        type: 'Feature' as const,
        geometry: {
          type: 'LineString' as const,
          coordinates: [
            [104.04, 21.775],
            [104.05, 21.779]
          ]
        },
        properties: {
          [savedRouteKey]: {
            version: 1,
            mode,
            avoidBlocked: true,
            lengthM: 500,
            stops: [
              { latitude: 21.775, longitude: 104.04 },
              { latitude: 21.779, longitude: 104.05 }
            ]
          }
        }
      }
    });
    expect(savedRouteOf(legacy('conditions'))?.mode).toBe('vehicle');
    expect(savedRouteOf(legacy('distance'))?.mode).toBe('vehicle');
    expect(savedRouteOf(legacy('terrain-gentle'))?.mode).toBe('foot');
    expect(savedRouteOf(legacy('rescue-foot'))?.mode).toBe('foot');

    expect(
      createSavedRouteRecord({
        name: 'Empty',
        route: { ...route, points: [p1] },
        stops: [{ origin: p1, source: 'map' }],
        mode: 'vehicle',
        avoidBlocked: true,
        sourceName: 'Saved'
      })
    ).toBeNull();
    expect(
      savedRouteOf({
        id: 'x',
        name: 'Line',
        role: 'reference',
        visible: true,
        source: { name: 'Test', format: 'drawing', importedAt: new Date().toISOString() },
        feature: {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [104.04, 21.775],
              [104.05, 21.779]
            ]
          },
          properties: {}
        }
      })
    ).toBeNull();
  });
});
