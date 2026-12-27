import type { GeometryRecord } from '../geo/vector/types';

export type RouteTravelMode = 'vehicle' | 'foot';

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
