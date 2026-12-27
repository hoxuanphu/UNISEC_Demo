import {
  createProjector,
  isSupportedProjectedCrs,
  proj4ForCrs,
  transformProjected,
  type GeographicPoint,
  type ProjectedPoint,
  type Projector
} from './projection/projector';

export {
  createProjector,
  isSupportedProjectedCrs,
  proj4ForCrs,
  transformProjected,
  type GeographicPoint,
  type ProjectedPoint,
  type Projector
};

/** Default v1 CRS of DEAR geometry (UTM 48N). WGS84 is only for display and exchange. */
export const dataCrs = 'EPSG:32648';
export const dataCrsProj4 = proj4ForCrs(dataCrs);

/** proj4 definition of a terrain or raster CRS, preferring the one its metadata carries. */
export const crsDefinition = (crs: { authority: string; code: number | string; proj4?: string | null }): string => {
  if (crs.proj4) return crs.proj4;
  const id = `${crs.authority}:${crs.code}`;
  return isSupportedProjectedCrs(id) ? proj4ForCrs(id) : id;
};

const projectorCache = new Map<string, Projector>([[dataCrs, createProjector(dataCrs)]]);

export function resolveProjector(crs?: string | Projector): Projector {
  if (!crs) return projectorCache.get(dataCrs)!;
  if (typeof crs !== 'string') return crs;
  const normalized = crs.trim().toUpperCase();
  let cached = projectorCache.get(normalized);
  if (!cached) {
    cached = createProjector(normalized);
    projectorCache.set(normalized, cached);
  }
  return cached;
}

export function isTerrainCrsCompatible(
  metadata: { crs: { authority: string; code: number | string; linear_unit?: string } } | null | undefined,
  workspaceCrs: string = dataCrs
): boolean {
  if (!metadata) return false;
  const terrainId = `${metadata.crs.authority.toUpperCase()}:${metadata.crs.code}`;
  return terrainId === workspaceCrs.trim().toUpperCase() && metadata.crs.linear_unit === 'metre';
}

export function crsLonBounds(crs: string = dataCrs): readonly [minLon: number, maxLon: number] {
  const zone = Number(resolveProjector(crs).crs.slice(-2));
  const east = zone * 6 - 180;
  return [east - 6, east];
}

export function roadProjected(latitude: number, longitude: number, crs?: string | Projector): ProjectedPoint {
  return resolveProjector(crs).toProjected(latitude, longitude);
}

export function roadGeographic(point: ProjectedPoint, crs?: string | Projector): GeographicPoint {
  return resolveProjector(crs).toGeographic(point);
}
