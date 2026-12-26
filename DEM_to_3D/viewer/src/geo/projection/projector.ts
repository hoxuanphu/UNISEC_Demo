import proj4 from 'proj4';

/** Planimetric position in a projected CRS, in metres. */
export type ProjectedPoint = { x: number; y: number };

/** Geographic position in WGS84 (EPSG:4326), in decimal degrees. */
export type GeographicPoint = { latitude: number; longitude: number };

export type Projector = {
  readonly crs: string;
  readonly proj4: string;
  toProjected(latitude: number, longitude: number): ProjectedPoint;
  toGeographic(point: ProjectedPoint): GeographicPoint;
};

/** WGS84 UTM projected metric zones (North: EPSG:32601–32660, South: EPSG:32701–32760). */
export const SUPPORTED_PROJECTED_CRS_PATTERN = /^EPSG:(326(0[1-9]|[1-5][0-9]|60)|327(0[1-9]|[1-5][0-9]|60))$/;

export function isSupportedProjectedCrs(crs: string): boolean {
  return typeof crs === 'string' && SUPPORTED_PROJECTED_CRS_PATTERN.test(crs);
}

export function proj4ForCrs(crs: string): string {
  if (!isSupportedProjectedCrs(crs)) {
    throw new Error(`Unsupported projected CRS: ${crs}`);
  }
  const code = Number(crs.slice(5));
  const south = code >= 32700;
  const zone = south ? code - 32700 : code - 32600;
  return `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`;
}

const cache = new Map<string, Projector>();

/** Create (or reuse) a validated WGS84 <-> projected metric CRS converter. */
export function createProjector(crs: string): Projector {
  const existing = cache.get(crs);
  if (existing) return existing;
  const def = proj4ForCrs(crs);
  const converter = proj4('EPSG:4326', def);
  const projector: Projector = {
    crs,
    proj4: def,
    toProjected(latitude: number, longitude: number): ProjectedPoint {
      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
      ) {
        throw new Error(`Invalid geographic coordinates: (${latitude}, ${longitude})`);
      }
      const [x, y] = converter.forward([longitude, latitude]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error(`Projection failed for ${crs}`);
      }
      return { x, y };
    },
    toGeographic(point: ProjectedPoint): GeographicPoint {
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new Error('Invalid projected coordinates');
      }
      const [longitude, latitude] = converter.inverse([point.x, point.y]);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        throw new Error(`Inverse projection failed for ${crs}`);
      }
      return { latitude, longitude };
    }
  };
  cache.set(crs, projector);
  return projector;
}

/** Explicit validated transform across two projected CRS boundaries. */
export function transformProjected(fromCrs: string, toCrs: string, point: ProjectedPoint): ProjectedPoint {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error('Invalid projected coordinates');
  }
  const source = createProjector(fromCrs);
  const target = createProjector(toCrs);
  if (source.crs === target.crs) return { x: point.x, y: point.y };
  const geo = source.toGeographic(point);
  return target.toProjected(geo.latitude, geo.longitude);
}
