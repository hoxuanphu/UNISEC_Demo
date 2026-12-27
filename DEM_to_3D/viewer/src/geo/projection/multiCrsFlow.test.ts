import { measurementPoint, canFinish, rectangleRing, radiusRing } from '../../features/measurement/core/geometry';
import { snapMeasurement, measurementGeometry } from '../../features/measurement/core/snapping';
import { describe, expect, it } from 'vitest';
import { createProjector, isTerrainCrsCompatible, roadGeographic, roadProjected } from '../projection';
import { withLocalRoadConditions } from '../../domain/roads/localRoadConditions';
import { surveyConditionAreas } from '../../domain/roads/surveyRoadConditions';
import { assessHouseholdAccess } from '../../features/presence/householdIsolation';
import {
  createSavedRouteRecord,
  savedRouteOf,
  savedRouteProjectedPoints,
  savedRouteToSelections
} from '../../features/routes/savedRoutes';
import { decisionGeoJSON } from '../../features/briefing/decisionGeoJSON';
import type { LocalNetwork } from '../../data/localNetwork';
import type { GeometryRecord } from '../vector/types';
import type { DecisionSnapshot } from '../../features/briefing/decisionSnapshot';
import type { ScenarioRoute } from '../../types/dear';

const CRS_49 = 'EPSG:32649';
const LAT = 18.5;
const LON = 111.0;

describe('FE-F03: end-to-end multi-CRS propagation (EPSG:32649)', () => {
  const utm49 = createProjector(CRS_49);
  const center49 = utm49.toProjected(LAT, LON); // x ≈ 500,000 m

  it('projects 111°E, 18.5°N to Easting ~500,000 m when CRS is EPSG:32649', () => {
    const projected = roadProjected(LAT, LON, CRS_49);
    expect(projected.x).toBeCloseTo(500_000, 1);
    expect(projected.y).toBeCloseTo(center49.y, 1);
    const geo = roadGeographic(projected, CRS_49);
    expect(geo.latitude).toBeCloseTo(LAT, 6);
    expect(geo.longitude).toBeCloseTo(LON, 6);
  });

  it('checks terrain CRS compatibility against workspace CRS instead of hardcoding 32648', () => {
    const meta49 = { crs: { authority: 'EPSG', code: 32649, linear_unit: 'metre' } };
    const meta48 = { crs: { authority: 'EPSG', code: 32648, linear_unit: 'metre' } };
    expect(isTerrainCrsCompatible(meta49, CRS_49)).toBe(true);
    expect(isTerrainCrsCompatible(meta48, CRS_49)).toBe(false);
    expect(isTerrainCrsCompatible(meta48, 'EPSG:32648')).toBe(true);
  });

  it('uses network CRS in withLocalRoadConditions and surveyConditionAreas', () => {
    const landslideRecord: GeometryRecord = {
      id: 'ls-49',
      name: 'Slide 49N',
      role: 'reference',
      visible: true,
      source: { name: 'survey', format: 'GeoJSON', importedAt: '2026-10-20T00:00:00Z' },
      feature: {
        type: 'Feature',
        properties: {
          dearLandslideArea: {
            schema: 'landslide-area/v1',
            state: 'occurred',
            part: 'undifferentiated',
            review: 'reviewed',
            reviewer: 'RS',
            reviewedAt: '2026-10-20T00:00:00Z',
            sources: ['field'],
            basis: 'Surveyed slide',
            observedAt: '2026-10-20T00:00:00Z',
            imageReference: '',
            imageResolutionM: null,
            boundaryAccuracyM: null,
            observationIds: [],
            networkVersion: 'net-49',
            roadLinks: [],
            mappedAt: '2026-10-20T00:00:00Z',
            updatedAt: '2026-10-20T00:00:00Z'
          }
        },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [LON - 0.0005, LAT - 0.0005],
              [LON + 0.0005, LAT - 0.0005],
              [LON + 0.0005, LAT + 0.0005],
              [LON - 0.0005, LAT + 0.0005],
              [LON - 0.0005, LAT - 0.0005]
            ]
          ]
        }
      }
    };

    const areas = surveyConditionAreas([landslideRecord], CRS_49);
    expect(areas).toHaveLength(1);
    expect(areas[0].ring[0].x).toBeCloseTo(499_947.22, 0);

    const network: LocalNetwork = {
      schemaVersion: 2,
      crs: CRS_49,
      dataKind: 'schematic-demo',
      source: { file: 'test.geojson', sha256: 'a'.repeat(64), observedAt: null, statusBasis: 'test' },
      topology: { method: 'endpoint-to-line', toleranceM: 5, crossingsConnected: false, excluded: [] },
      roads: [
        {
          id: 'R49-1',
          name: ['Đường 49N', 'Road 49N'],
          cls: 'primary',
          len: 0.4,
          status: 'open',
          points: [
            { x: center49.x - 200, y: center49.y },
            { x: center49.x + 200, y: center49.y }
          ]
        }
      ],
      places: [],
      areas: [],
      closures: []
    };

    const evaluated = withLocalRoadConditions(network, [landslideRecord]);
    expect(evaluated.conditions?.areaLinks.length).toBeGreaterThan(0);
  });

  it('evaluates household isolation using EPSG:32649 network CRS', () => {
    const network: Pick<LocalNetwork, 'roads' | 'places' | 'crs'> = {
      crs: CRS_49,
      roads: [
        {
          id: 'R49-1',
          name: ['Đường 49N', 'Road 49N'],
          cls: 'primary',
          len: 0.4,
          status: 'open',
          points: [
            { x: center49.x - 200, y: center49.y },
            { x: center49.x + 200, y: center49.y }
          ]
        }
      ],
      places: [
        {
          id: 'village-49',
          name: 'Village 49N',
          kind: 'village',
          longitude: LON,
          latitude: LAT,
          projected: { x: center49.x + 190, y: center49.y },
          placemarkIndex: 0
        }
      ]
    };
    const [result] = assessHouseholdAccess(network, [
      {
        id: 'hut-49',
        name: ['Lán 49N', 'Hut 49N'],
        latitude: LAT,
        longitude: LON,
        households: 2,
        people: 6,
        devices: 1,
        lastSeenAt: '2026-10-20T00:00:00Z'
      }
    ]);
    expect(result.projected.x).toBeCloseTo(500_000, 1);
    expect(result.access?.roadId).toBe('R49-1');
    expect(result.access?.distanceM).toBeLessThan(10);
  });

  it('round-trips saved routes and decisionGeoJSON in EPSG:32649', () => {
    const p1 = { x: center49.x, y: center49.y };
    const p2 = { x: center49.x + 500, y: center49.y + 300 };
    const route: ScenarioRoute = {
      id: 'rt-49',
      communityId: 'c1',
      name: ['Tuyến 49N', 'Route 49N'],
      type: 'direct',
      status: 'open',
      lengthKm: 0.58,
      points: [p1, p2],
      segs: []
    };
    const record = createSavedRouteRecord({
      name: 'Route 49N',
      route,
      stops: [
        { origin: p1, source: 'map' },
        { origin: p2, source: 'map' }
      ],
      mode: 'foot',
      avoidBlocked: true,
      sourceName: 'test',
      crs: CRS_49
    });
    expect(record).not.toBeNull();
    const coords = (record!.feature.geometry as { type: 'LineString'; coordinates: [number, number][] }).coordinates;
    expect(coords[0][0]).toBeCloseTo(LON, 5);
    expect(coords[0][1]).toBeCloseTo(LAT, 5);

    const meta = savedRouteOf(record!);
    expect(meta).not.toBeNull();
    const selections = savedRouteToSelections(meta!, CRS_49);
    expect(selections[0].origin.x).toBeCloseTo(500_000, 1);
    const projectedBack = savedRouteProjectedPoints(record!, CRS_49);
    expect(projectedBack[0].x).toBeCloseTo(500_000, 1);

    const snapshot = {
      incidentId: 'inc-49',
      datasetVersion: 'v2-49',
      asOf: '2026-10-20T00:00:00Z',
      dataKind: 'synthetic',
      reviewStatus: 'draft',
      appliedReportIds: [],
      crs: CRS_49,
      aoi: {
        id: 'aoi-49',
        name: ['AOI', 'AOI'],
        observedAt: '2026-10-20T00:00:00Z',
        source: 'test',
        points: [
          { x: center49.x - 1000, y: center49.y - 1000 },
          { x: center49.x + 1000, y: center49.y - 1000 },
          { x: center49.x + 1000, y: center49.y + 1000 },
          { x: center49.x - 1000, y: center49.y + 1000 },
          { x: center49.x - 1000, y: center49.y - 1000 }
        ]
      },
      roads: [],
      communities: [
        {
          id: 'c1',
          name: ['Bản 49', 'Village 49'],
          commune: 'Xã 49',
          pop: 100,
          hh: 25,
          prio: 'high',
          projected: p1
        }
      ],
      community: { id: 'c1' },
      hazards: [],
      responseSites: [],
      evidence: [],
      route: null,
      assessment: {},
      sources: [],
      routingMethod: 'dijkstra',
      routingAssumptions: {}
    } as unknown as DecisionSnapshot;

    const geojson = decisionGeoJSON(snapshot);
    const commFeature = geojson.features.find((f) => f.id === 'community:c1');
    expect(commFeature?.geometry.type).toBe('Point');
    const [outLon, outLat] = (commFeature!.geometry as { type: 'Point'; coordinates: [number, number] }).coordinates;
    expect(outLon).toBeCloseTo(LON, 5);
    expect(outLat).toBeCloseTo(LAT, 5);
  });
});

it('FE-F03: preserves zone 49 for measurement, snapping and sketches', () => {
  const crs = 'EPSG:32649';
  const p = measurementPoint(18.5, 111, crs)!;
  const q = measurementPoint(18.501, 111.001, crs)!;
  expect(canFinish('rectangle', [p, q])).toBe(true);
  expect(rectangleRing([p, q])).toHaveLength(4);
  expect(radiusRing([p, q])).toHaveLength(72);
  const scene = {
    roads: [{ id: 'r', name: ['R', 'R'], status: 'open', points: [p, q] }],
    layers: { roads: true },
    hazards: [],
    selectedObjectId: 'road:r'
  } as unknown as Parameters<typeof measurementGeometry>[0];
  const { sources } = measurementGeometry(scene, 'en', crs);
  expect(sources[0].points[0].lng).toBeCloseTo(111, 6);
  const mid = { ...p, x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
  const hit = snapMeasurement(mid, sources, (x) => x);
  expect(hit.name).toBe('R');
  expect(hit.point.lng).toBeCloseTo(111.0005, 5);
});
