import proj4 from 'proj4';

/** Planimetric position in a projected CRS, in metres. */
export type ProjectedPoint = { x: number; y: number };

/** The one CRS of DEAR geometry (UTM 48N). WGS84 is only for display and exchange. */
export const dataCrs = 'EPSG:32648';
export const dataCrsProj4 = '+proj=utm +zone=48 +datum=WGS84 +units=m +no_defs';
/** proj4 definition of a terrain or raster CRS, preferring the one its metadata carries. */
export const crsDefinition = (crs: { authority: string; code: number | string; proj4?: string | null }): string =>
  crs.proj4 || `${crs.authority}:${crs.code}`;

const data = proj4('EPSG:4326', dataCrsProj4);

export function roadProjected(latitude: number, longitude: number): ProjectedPoint {
  const [x, y] = data.forward([longitude, latitude]);
  return { x, y };
}
export function roadGeographic(point: ProjectedPoint): { latitude: number; longitude: number } {
  const [longitude, latitude] = data.inverse([point.x, point.y]);
  return { latitude, longitude };
}
