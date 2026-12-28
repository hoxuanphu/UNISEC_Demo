import { setLocalMapSource, validateLocalMapSource } from '../map/localMapSource';
import { readResponse } from '../../shared/http/readResponse';
import { loadReferenceDataset } from '../geodata/referenceDataset';
import { loadFieldDataset } from '../landslides/fieldDataset';
import { apiRepository, preparedRepository, workspaceConfiguration } from '../../data/ScenarioRepository';
import type { IncidentPacket } from '../../data/incidentPacket';
import { loadScenarioManifest, type ScenarioManifest } from '../../data/scenarioManifest';
import { loadTerrainGrid, loadTerrainMetadata } from '../../terrain/loadTerrain';

export function validateWorkspaceManifest(manifest: ScenarioManifest, packet: IncidentPacket): void {
  if (
    manifest.incidentId !== packet.incident.id ||
    manifest.snapshotAt !== packet.incident.asOf ||
    manifest.crs !== packet.crs ||
    manifest.datasetVersion !== packet.datasetVersion ||
    manifest.dataKind !== packet.dataKind ||
    manifest.reviewStatus !== packet.reviewStatus ||
    manifest.counts.communities !== packet.communities.length ||
    manifest.counts.roads !== packet.roads.length ||
    manifest.counts.hazards !== packet.hazards.length
  ) {
    throw new Error('Scenario data does not match its manifest');
  }
}

/** Commit a complete, validated packet/terrain pair to the UI in one operation. */
export async function loadWorkspaceDataset(
  signal: AbortSignal,
  apiBase = '',
  authHeaders?: HeadersInit,
  manifestUrlOverride?: string
) {
  const configuration = await workspaceConfiguration(signal);
  const useApiMode =
    !configuration.offline && (!!apiBase || !!manifestUrlOverride || configuration.dataSource === 'api');
  const effectiveApiBase = (apiBase || configuration.apiBaseUrl || '').replace(/\/$/, '');
  const resolveApiUrl = (url: string) =>
    useApiMode && effectiveApiBase && url.startsWith('/api/') ? `${effectiveApiBase}${url}` : url;
  const resolveAsset = <T extends { url: string }>(asset: T): T => {
    const url = resolveApiUrl(asset.url);
    return url === asset.url ? asset : { ...asset, url };
  };
  const resolveTerrainAssets = <T extends ScenarioManifest['terrain']>(group: T): T => ({
    ...group,
    glb: resolveAsset(group.glb),
    grid: resolveAsset(group.grid),
    metadata: resolveAsset(group.metadata),
    ...(group.image ? { image: resolveAsset(group.image) } : {})
  });
  const resolveManifestUrls = (raw: ScenarioManifest): ScenarioManifest => {
    if (!useApiMode || !effectiveApiBase) return raw;
    return {
      ...raw,
      terrain: resolveTerrainAssets(raw.terrain),
      ...(raw.terrainContext ? { terrainContext: raw.terrainContext.map(resolveTerrainAssets) } : {}),
      ...(raw.workspace ? { workspace: resolveAsset(raw.workspace) } : {}),
      ...(raw.fieldData ? { fieldData: resolveAsset(raw.fieldData) } : {}),
      ...(raw.referenceData ? { referenceData: resolveAsset(raw.referenceData) } : {}),
      ...(raw.analysisImagery ? { analysisImagery: resolveAsset(raw.analysisImagery) } : {}),
      ...(raw.fieldPhotos ? { fieldPhotos: resolveAsset(raw.fieldPhotos) } : {}),
      ...(raw.roadNetwork ? { roadNetwork: resolveAsset(raw.roadNetwork) } : {}),
      ...(raw.residentPresence ? { residentPresence: resolveAsset(raw.residentPresence) } : {})
    };
  };
  const rawManifestPath = manifestUrlOverride ?? configuration.manifestUrl;
  const manifestUrl = resolveApiUrl(rawManifestPath);
  const manifestIncidentIdMatch = /\/api\/v1\/incidents\/([a-zA-Z0-9._-]+)\/manifest$/.exec(rawManifestPath);
  const apiIncidentId = manifestIncidentIdMatch?.[1] ?? undefined;
  const rawManifest = useApiMode
    ? await loadScenarioManifest(manifestUrl, signal, {
        allowApiAssets: true,
        ...(authHeaders ? { headers: authHeaders } : {})
      })
    : await loadScenarioManifest(manifestUrl, signal);
  const manifest = resolveManifestUrls(rawManifest);
  if (!manifest.workspace) throw new Error('Incident packet is missing from the manifest');
  const requestHeaders = useApiMode ? authHeaders : undefined;
  const repository = useApiMode
    ? apiRepository(effectiveApiBase, apiIncidentId ?? manifest.incidentId, requestHeaders)
    : preparedRepository(manifest.workspace);
  const packet = await repository.load(signal);
  validateWorkspaceManifest(manifest, packet);
  const assets = [manifest.terrain, ...(manifest.terrainContext ?? [])];
  const [metadata, fieldDataset, referenceDataset] = await Promise.all([
    Promise.all(
      assets.map((asset) => {
        const urls = { metadata: resolveApiUrl(asset.metadata.url), grid: resolveApiUrl(asset.grid.url) };
        return requestHeaders ? loadTerrainMetadata(urls, signal, requestHeaders) : loadTerrainMetadata(urls, signal);
      })
    ),
    manifest.fieldData
      ? loadFieldDataset(resolveAsset(manifest.fieldData), packet.datasetVersion, signal, requestHeaders)
      : undefined,
    manifest.referenceData
      ? loadReferenceDataset(resolveAsset(manifest.referenceData), signal, requestHeaders)
      : undefined
  ]);
  if (metadata.some(({ crs }) => `${crs.authority}:${crs.code}` !== manifest.crs)) {
    throw new Error('Terrain CRS does not match its manifest');
  }
  const localMap =
    configuration.offline && configuration.localMap
      ? validateLocalMapSource(await (await readResponse(configuration.localMap, signal)).json())
      : null;
  signal.throwIfAborted();
  setLocalMapSource(localMap);
  const prepared = fieldDataset
    ? { ...fieldDataset, additionalSources: referenceDataset ? [referenceDataset] : [] }
    : referenceDataset;
  return {
    manifest,
    packet,
    terrain: { metadata: metadata[0] },
    /** Elevations are several megabytes and no map symbol waits for them. Main terrain first, then its context. */
    loadGrids: () =>
      Promise.all(
        assets.map((asset, index) => {
          const url = resolveApiUrl(asset.grid.url);
          return requestHeaders
            ? loadTerrainGrid(metadata[index], url, signal, requestHeaders)
            : loadTerrainGrid(metadata[index], url, signal);
        })
      ),
    fieldDataset: prepared,
    offline: configuration.offline,
    localMap: !!localMap
  };
}
