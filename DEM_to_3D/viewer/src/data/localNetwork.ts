import { isSupportedProjectedCrs } from '../geo/projection/projector';
import type { RoadSegment } from '../types/dear';
export type NetworkPlace = {
  id: string;
  name: string;
  kind: 'village' | 'hlz';
  longitude: number;
  latitude: number;
  projected: {
    x: number;
    y: number;
  };
  placemarkIndex: number;
};
export type LocalRoadAreaLink = {
  roadId: string;
  areaId: string;
  state: 'occurred' | 'potential';
  roadPoint: { x: number; y: number };
  areaPoint: { x: number; y: number };
  distanceM: number;
};
export type LocalNetwork = {
  schemaVersion: 1 | 2;
  crs: string;
  dataKind: 'schematic-demo';
  source: {
    file: string;
    sha256: string;
    observedAt: null;
    statusBasis: string;
  };
  topology: {
    method: 'endpoint-to-line';
    toleranceM: number;
    crossingsConnected: false;
    excluded: Array<{
      placemarkIndex: number;
      reason: string;
    }>;
  };
  /** Roads drawn red in the source KMZ. Its original lines stay in local-network.source.json. */
  closures: Array<{ id: string; longitude: number; latitude: number }>;
  roads: RoadSegment[];
  conditions?: {
    source: 'authored-scenario';
    observedAt: null;
    roadIds: readonly string[];
    areaLinks: LocalRoadAreaLink[];
  };
  places: NetworkPlace[];
  areas: Array<{
    id: string;
    kind: 'water' | 'landslide';
    coordinates: number[][];
  }>;
};
/** Projected UTM metric bounds, which reject swapped axes and degrees across all UTM zones. */
const point = (p: { x: number; y: number }) =>
  p && Number.isFinite(p.x) && Number.isFinite(p.y) && p.x > 100000 && p.x < 900000 && p.y >= 0 && p.y < 10000000;
export function validateLocalNetwork(value: unknown, expectedCrs?: string): LocalNetwork {
  const d = value as LocalNetwork;
  if (
    !d ||
    (d.schemaVersion !== 1 && d.schemaVersion !== 2) ||
    !isSupportedProjectedCrs(d.crs) ||
    (d.schemaVersion === 1 && d.crs !== 'EPSG:32648')
  ) {
    throw new Error('Invalid commune road network');
  }
  if (expectedCrs !== undefined && d.crs !== expectedCrs) {
    throw new Error(`Local network CRS (${d.crs}) does not match manifest (${expectedCrs})`);
  }
  if (
    d.dataKind !== 'schematic-demo' ||
    !d.source ||
    !/^[a-f0-9]{64}$/.test(d.source.sha256) ||
    d.topology?.crossingsConnected !== false ||
    !Array.isArray(d.closures) ||
    !d.closures.every((c) => typeof c.id === 'string' && Number.isFinite(c.longitude) && Number.isFinite(c.latitude)) ||
    !Array.isArray(d.roads) ||
    !d.roads.length ||
    d.roads.length > 500 ||
    !d.roads.every(
      (r) =>
        typeof r.id === 'string' &&
        ['open', 'uncertain', 'blocked'].includes(r.status) &&
        Array.isArray(r.points) &&
        r.points.length >= 2 &&
        r.points.length < 50000 &&
        r.points.every(point)
    ) ||
    new Set(d.roads.map((r) => r.id)).size !== d.roads.length ||
    !Array.isArray(d.places) ||
    !d.places.every(
      (p) =>
        typeof p.name === 'string' && point(p.projected) && Number.isFinite(p.longitude) && Number.isFinite(p.latitude)
    ) ||
    !Array.isArray(d.areas) ||
    !d.areas.every(
      (a) =>
        ['water', 'landslide'].includes(a.kind) &&
        a.coordinates.length >= 3 &&
        a.coordinates.every(
          (p) => p.length === 2 && p.every(Number.isFinite) && p[0] >= -180 && p[0] <= 180 && p[1] >= -90 && p[1] <= 90
        )
    )
  )
    throw new Error('Invalid commune road network');
  return d;
}
