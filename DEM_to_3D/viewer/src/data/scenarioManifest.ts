import { isSupportedProjectedCrs } from '../geo/projection/projector';
import { readResponse } from '../shared/http/readResponse';

export type ScenarioAsset = {
  url: string;
  byteLength: number;
  sha256: string;
};

/** The GLB is the exported source; the app builds its surface from the grid and image. */
export type TerrainAssets = {
  glb: ScenarioAsset;
  grid: ScenarioAsset;
  metadata: ScenarioAsset;
  image?: ScenarioAsset;
};

export type ScenarioManifest = {
  schemaVersion: 1 | 2;
  datasetVersion: string;
  dataKind: 'synthetic' | 'historical' | 'operational';
  reviewStatus: 'draft' | 'reviewed' | 'published';
  incidentId: string;
  snapshotAt: string;
  crs: string;
  counts: { communities: number; roads: number; hazards: number };
  terrain: TerrainAssets;
  workspace?: ScenarioAsset;
  fieldData?: ScenarioAsset;
  referenceData?: ScenarioAsset;
  analysisImagery?: ScenarioAsset;
  fieldPhotos?: ScenarioAsset;
  residentPresence?: ScenarioAsset;
  /** Commune roads, villages and mapped areas around the incident. */
  roadNetwork?: ScenarioAsset;
  terrainContext?: TerrainAssets[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Invalid manifest: ${field}`);
  return value;
}

function requireCount(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`Invalid manifest: ${field}`);
  return value as number;
}

export type ScenarioManifestOptions = {
  allowApiAssets?: boolean;
};

const apiAssetPattern = /^\/api\/v1\/incidents\/[a-zA-Z0-9._-]+\/assets\/[a-zA-Z0-9._/-]+$/;

function requireAsset(
  value: unknown,
  field: string,
  kind: 'terrain' | 'workspace' | 'field' | 'reference' | 'imagery' | 'photos' | 'presence' | 'network' = 'terrain',
  allowApiAssets = false
): ScenarioAsset {
  if (!isRecord(value)) throw new Error(`Invalid manifest: ${field}`);
  const url = requireString(value.url, `${field}.url`);
  const validPreparedUrl =
    kind === 'network'
      ? /^\/scenarios\/[a-zA-Z0-9._/-]+\/local-network\.json$/.test(url)
      : kind === 'presence'
        ? /^\/scenarios\/[a-zA-Z0-9._/-]+\/resident-presence\.json$/.test(url)
        : kind === 'photos'
          ? /^\/scenarios\/[a-zA-Z0-9._/-]+\/photos\.json$/.test(url)
          : kind === 'imagery'
            ? /^\/scenarios\/[a-zA-Z0-9._/-]+\/imagery\.json$/.test(url)
            : kind === 'reference'
              ? /^\/scenarios\/[a-zA-Z0-9._/-]+\.geojson$/.test(url)
              : kind === 'field'
                ? /^\/scenarios\/[a-zA-Z0-9._/-]+\.kml$/.test(url)
                : kind === 'workspace'
                  ? /^\/scenarios\/[a-zA-Z0-9._/-]+\/incident\.json$/.test(url)
                  : /^\/terrain\/[a-zA-Z0-9._-]+$/.test(url);
  const validApiUrl = allowApiAssets && apiAssetPattern.test(url) && !url.endsWith('/');
  if (
    (!validPreparedUrl && !validApiUrl) ||
    url.includes('..') ||
    url.includes('//') ||
    url.includes('\\') ||
    url.includes('?') ||
    url.includes('#')
  ) {
    throw new Error(`Invalid manifest: ${field}.url`);
  }
  const byteLength = requireCount(value.byteLength, `${field}.byteLength`);
  if (byteLength === 0) throw new Error(`Invalid manifest: ${field}.byteLength`);
  const sha256 = requireString(value.sha256, `${field}.sha256`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`Invalid manifest: ${field}.sha256`);
  return { url, byteLength, sha256 };
}

function requireTerrain(value: Record<string, unknown>, field: string, allowApiAssets = false): TerrainAssets {
  return {
    glb: requireAsset(value.glb, `${field}.glb`, 'terrain', allowApiAssets),
    grid: requireAsset(value.grid, `${field}.grid`, 'terrain', allowApiAssets),
    metadata: requireAsset(value.metadata, `${field}.metadata`, 'terrain', allowApiAssets),
    ...(value.image ? { image: requireAsset(value.image, `${field}.image`, 'terrain', allowApiAssets) } : {})
  };
}

export function validateScenarioManifest(value: unknown, options: ScenarioManifestOptions = {}): ScenarioManifest {
  const allowApiAssets = options.allowApiAssets === true;
  if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2))
    throw new Error('Unsupported scenario manifest version');
  const schemaVersion = value.schemaVersion;
  const datasetVersion = requireString(value.datasetVersion, 'datasetVersion');
  const incidentId = requireString(value.incidentId, 'incidentId');
  const snapshotAt = requireString(value.snapshotAt, 'snapshotAt');
  const crs = requireString(value.crs, 'crs');
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(snapshotAt) ||
    !Number.isFinite(Date.parse(snapshotAt))
  )
    throw new Error('Invalid manifest: snapshotAt');
  if (!isSupportedProjectedCrs(crs) || (schemaVersion === 1 && crs !== 'EPSG:32648')) {
    throw new Error('Invalid manifest: crs');
  }
  if (value.dataKind !== 'synthetic' && value.dataKind !== 'historical' && value.dataKind !== 'operational') {
    throw new Error('Invalid manifest: dataKind');
  }
  if (value.reviewStatus !== 'draft' && value.reviewStatus !== 'reviewed' && value.reviewStatus !== 'published') {
    throw new Error('Invalid manifest: reviewStatus');
  }
  if (!isRecord(value.counts) || !isRecord(value.terrain)) throw new Error('Invalid manifest: counts or terrain');
  const counts = {
    communities: requireCount(value.counts.communities, 'counts.communities'),
    roads: requireCount(value.counts.roads, 'counts.roads'),
    hazards: requireCount(value.counts.hazards, 'counts.hazards')
  };
  const terrain = requireTerrain(value.terrain, 'terrain', allowApiAssets);
  if (new Set(Object.values(terrain).map((asset) => asset.url)).size !== Object.keys(terrain).length) {
    throw new Error('Invalid manifest: duplicate terrain URLs');
  }
  if (value.terrainContext !== undefined && (!Array.isArray(value.terrainContext) || value.terrainContext.length > 3))
    throw new Error('Invalid manifest: terrainContext');
  const terrainContext = (value.terrainContext as unknown[] | undefined)?.map((item, index) => {
    if (!isRecord(item)) throw new Error('Invalid manifest: terrainContext');
    return requireTerrain(item, `terrainContext.${index}`, allowApiAssets);
  });
  const terrainUrls = [
    ...Object.values(terrain),
    ...(terrainContext ?? []).flatMap((group) => Object.values(group))
  ].map((asset) => asset.url);
  if (new Set(terrainUrls).size !== terrainUrls.length) throw new Error('Invalid manifest: duplicate terrain URLs');
  return {
    schemaVersion,
    datasetVersion,
    dataKind: value.dataKind,
    reviewStatus: value.reviewStatus,
    incidentId,
    snapshotAt,
    crs,
    counts,
    terrain,
    ...(value.workspace ? { workspace: requireAsset(value.workspace, 'workspace', 'workspace', allowApiAssets) } : {}),
    ...(value.fieldData ? { fieldData: requireAsset(value.fieldData, 'fieldData', 'field', allowApiAssets) } : {}),
    ...(value.referenceData
      ? { referenceData: requireAsset(value.referenceData, 'referenceData', 'reference', allowApiAssets) }
      : {}),
    ...(value.residentPresence
      ? { residentPresence: requireAsset(value.residentPresence, 'residentPresence', 'presence', allowApiAssets) }
      : {}),
    ...(value.roadNetwork
      ? { roadNetwork: requireAsset(value.roadNetwork, 'roadNetwork', 'network', allowApiAssets) }
      : {}),
    ...(value.fieldPhotos
      ? { fieldPhotos: requireAsset(value.fieldPhotos, 'fieldPhotos', 'photos', allowApiAssets) }
      : {}),
    ...(value.analysisImagery
      ? { analysisImagery: requireAsset(value.analysisImagery, 'analysisImagery', 'imagery', allowApiAssets) }
      : {}),
    ...(terrainContext?.length ? { terrainContext } : {})
  };
}

export async function loadScenarioManifest(
  url: string,
  signal?: AbortSignal,
  options?: ScenarioManifestOptions & { headers?: HeadersInit }
): Promise<ScenarioManifest> {
  const response = options?.headers
    ? await readResponse(url, signal, undefined, options.headers)
    : await readResponse(url, signal);
  return validateScenarioManifest(await response.json(), options);
}
