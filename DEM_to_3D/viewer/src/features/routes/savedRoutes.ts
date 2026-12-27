import type { ScenarioRoute } from '../../types/dear';
import type { JourneySelection } from '../../domain/roads/journeyAnalysis';
import type { GeometryRecord } from '../../geo/vector/types';
import { validateGeometry } from '../../geo/vector/validateGeometry';
import { roadGeographic, roadProjected } from '../../geo/projection';
import {
  savedRouteKey,
  savedRouteOf,
  type RouteTravelMode,
  type SavedRouteMeta,
  type SavedRouteStop
} from '../../contracts/savedRoute';

export { savedRouteKey, savedRouteOf, type RouteTravelMode, type SavedRouteMeta, type SavedRouteStop };

export function createSavedRouteRecord({
  name,
  route,
  stops,
  mode,
  avoidBlocked,
  sourceName,
  crs
}: {
  name: string;
  route: ScenarioRoute;
  stops: ReadonlyArray<JourneySelection>;
  mode: RouteTravelMode;
  avoidBlocked: boolean;
  sourceName: string;
  crs?: string;
}): GeometryRecord | null {
  if (stops.length < 2 || route.points.length < 2) return null;
  const coordinates: Array<[number, number]> = [];
  for (const point of route.points) {
    const geo = roadGeographic(point, crs);
    const prev = coordinates.at(-1);
    if (prev && Math.abs(prev[0] - geo.longitude) < 1e-9 && Math.abs(prev[1] - geo.latitude) < 1e-9) continue;
    coordinates.push([geo.longitude, geo.latitude]);
  }
  if (coordinates.length < 2) return null;
  const geometry = validateGeometry({ type: 'LineString', coordinates });
  const validPaths = (route.approaches ?? []).flatMap((item) => (item.path ? [item.path] : []));
  const terrainLengthM = validPaths.length ? validPaths.reduce((sum, path) => sum + path.lengthM, 0) : 0;
  const totalLengthM = Math.round(route.lengthKm * 1000 * 10) / 10;
  const roadLengthM = Math.max(0, Math.round((totalLengthM - terrainLengthM) * 10) / 10);
  const ascentM = validPaths.length ? validPaths.reduce((sum, path) => sum + path.ascentM, 0) : undefined;
  const descentM = validPaths.length ? validPaths.reduce((sum, path) => sum + path.descentM, 0) : undefined;
  const maxGrade = validPaths.length ? Math.max(...validPaths.map((path) => path.maxGrade)) : undefined;
  const savedStops: SavedRouteStop[] = stops.map((stop) => {
    const geo = roadGeographic(stop.origin, crs);
    return {
      latitude: geo.latitude,
      longitude: geo.longitude,
      ...(stop.label ? { label: stop.label } : {}),
      ...(stop.source ? { source: stop.source } : {})
    };
  });
  const trimmedName = name.trim().slice(0, 160);
  const meta: SavedRouteMeta = {
    version: 1,
    mode,
    avoidBlocked,
    lengthM: totalLengthM,
    roadLengthM,
    terrainLengthM: Math.round(terrainLengthM * 10) / 10,
    ...(ascentM !== undefined ? { ascentM: Math.round(ascentM * 10) / 10 } : {}),
    ...(descentM !== undefined ? { descentM: Math.round(descentM * 10) / 10 } : {}),
    ...(maxGrade !== undefined ? { maxGrade } : {}),
    stops: savedStops
  };
  return {
    id: crypto.randomUUID(),
    name: trimmedName,
    feature: {
      type: 'Feature',
      geometry,
      properties: {
        name: trimmedName,
        shape: 'line',
        [savedRouteKey]: meta
      }
    },
    role: 'reference',
    visible: true,
    source: { name: sourceName, format: 'drawing', importedAt: new Date().toISOString() }
  };
}

export function savedRouteRecords(records: readonly GeometryRecord[]): GeometryRecord[] {
  return records.filter((record) => savedRouteOf(record) !== null);
}

export function savedRouteToSelections(meta: SavedRouteMeta, crs?: string): JourneySelection[] {
  return meta.stops.map((stop) => ({
    origin: roadProjected(stop.latitude, stop.longitude, crs),
    source: stop.source ?? 'map',
    ...(stop.label ? { label: stop.label } : {})
  }));
}

export function savedRouteProjectedPoints(record: GeometryRecord, crs?: string): Array<{ x: number; y: number }> {
  if (record.feature.geometry.type !== 'LineString') return [];
  return record.feature.geometry.coordinates.map(([lon, lat]) => roadProjected(lat, lon, crs));
}
