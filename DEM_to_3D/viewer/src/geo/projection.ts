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

const v1Projector = createProjector(dataCrs);

export function roadProjected(latitude: number, longitude: number): ProjectedPoint {
  return v1Projector.toProjected(latitude, longitude);
}

export function roadGeographic(point: ProjectedPoint): GeographicPoint {
  return v1Projector.toGeographic(point);
}
