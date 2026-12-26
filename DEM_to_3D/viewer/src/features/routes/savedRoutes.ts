import type { ScenarioRoute } from '../../types/dear';
import type { JourneySelection } from '../../domain/roads/journeyAnalysis';
import type { TravelMode } from '../../domain/roads/hybridRoutePlan';
import type { GeometryRecord } from '../../geo/vector/types';
import { validateGeometry } from '../../geo/vector/validateGeometry';
import { roadGeographic, roadProjected } from '../../geo/projection';
import { getDefaultDearDatabase, type DearLocalDatabase } from '../../repositories/local/database';

export type RouteTravelMode = TravelMode;

export const savedRouteKey = 'dearSavedRoute' as const;

export type SavedRouteStop = {
  latitude: number;
  longitude: number;
  label?: string;
  source?: string;
};

export type SavedRouteMeta = {
  version: 1;
  mode: RouteTravelMode;
  avoidBlocked: boolean;
  lengthM: number;
  roadLengthM?: number;
  terrainLengthM?: number;
  ascentM?: number;
  descentM?: number;
  maxGrade?: number;
  stops: SavedRouteStop[];
};

function parseSavedMode(raw: unknown): RouteTravelMode | null {
  if (raw === 'vehicle' || raw === 'distance' || raw === 'conditions') return 'vehicle';
  if (raw === 'foot' || raw === 'rescue-foot' || raw === 'terrain-gentle') return 'foot';
  return null;
}

export function savedRouteOf(record: GeometryRecord): SavedRouteMeta | null {
  if (record.feature.geometry.type !== 'LineString') return null;
  const raw = record.feature.properties[savedRouteKey];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const meta = raw as Record<string, unknown>;
  if (meta.version !== 1) return null;
  const mode = parseSavedMode(meta.mode);
  if (!mode) return null;
  if (typeof meta.avoidBlocked !== 'boolean') return null;
  if (typeof meta.lengthM !== 'number' || !Number.isFinite(meta.lengthM) || meta.lengthM < 0) return null;
  if (!Array.isArray(meta.stops) || meta.stops.length < 2) return null;
  const stops: SavedRouteStop[] = [];
  for (const item of meta.stops) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const stop = item as Record<string, unknown>;
    if (
      typeof stop.latitude !== 'number' ||
      !Number.isFinite(stop.latitude) ||
      typeof stop.longitude !== 'number' ||
      !Number.isFinite(stop.longitude)
    )
      return null;
    stops.push({
      latitude: stop.latitude,
      longitude: stop.longitude,
      ...(typeof stop.label === 'string' ? { label: stop.label } : {}),
      ...(typeof stop.source === 'string' ? { source: stop.source } : {})
    });
  }
  return {
    version: 1,
    mode,
    avoidBlocked: meta.avoidBlocked,
    lengthM: meta.lengthM,
    ...(typeof meta.roadLengthM === 'number' && Number.isFinite(meta.roadLengthM)
      ? { roadLengthM: meta.roadLengthM }
      : {}),
    ...(typeof meta.terrainLengthM === 'number' && Number.isFinite(meta.terrainLengthM)
      ? { terrainLengthM: meta.terrainLengthM }
      : {}),
    ...(typeof meta.ascentM === 'number' && Number.isFinite(meta.ascentM) ? { ascentM: meta.ascentM } : {}),
    ...(typeof meta.descentM === 'number' && Number.isFinite(meta.descentM) ? { descentM: meta.descentM } : {}),
    ...(typeof meta.maxGrade === 'number' && Number.isFinite(meta.maxGrade) ? { maxGrade: meta.maxGrade } : {}),
    stops
  };
}

export function createSavedRouteRecord({
  name,
  route,
  stops,
  mode,
  avoidBlocked,
  sourceName
}: {
  name: string;
  route: ScenarioRoute;
  stops: ReadonlyArray<JourneySelection>;
  mode: RouteTravelMode;
  avoidBlocked: boolean;
  sourceName: string;
}): GeometryRecord | null {
  if (stops.length < 2 || route.points.length < 2) return null;
  const coordinates: Array<[number, number]> = [];
  for (const point of route.points) {
    const geo = roadGeographic(point);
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
    const geo = roadGeographic(stop.origin);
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

export function savedRouteToSelections(meta: SavedRouteMeta): JourneySelection[] {
  return meta.stops.map((stop) => ({
    origin: roadProjected(stop.latitude, stop.longitude),
    source: stop.source ?? 'map',
    ...(stop.label ? { label: stop.label } : {})
  }));
}

export function savedRouteProjectedPoints(record: GeometryRecord): Array<{ x: number; y: number }> {
  if (record.feature.geometry.type !== 'LineString') return [];
  return record.feature.geometry.coordinates.map(([lon, lat]) => roadProjected(lat, lon));
}

export async function saveRouteRecordAsync(
  record: GeometryRecord,
  db: DearLocalDatabase = getDefaultDearDatabase()
): Promise<void> {
  if (!savedRouteOf(record)) throw new Error('Invalid saved route record');
  await db.transaction(['savedRoutes'], 'readwrite', async (tx) => {
    await tx.store('savedRoutes').put(record as unknown as Record<string, unknown>);
  });
}

export async function listSavedRoutesAsync(
  db: DearLocalDatabase = getDefaultDearDatabase()
): Promise<GeometryRecord[]> {
  return db.transaction(['savedRoutes'], 'readonly', async (tx) => {
    const all = await tx.store('savedRoutes').getAll<GeometryRecord>();
    return all.filter((record) => savedRouteOf(record) !== null);
  });
}
