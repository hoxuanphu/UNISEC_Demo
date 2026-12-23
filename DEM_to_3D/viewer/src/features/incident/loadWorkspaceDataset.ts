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
export async function loadWorkspaceDataset(signal: AbortSignal, apiBase = '') {
  const configuration = await workspaceConfiguration(signal);
  const manifest = await loadScenarioManifest(configuration.manifestUrl, signal);
  if (!manifest.workspace) throw new Error('Incident packet is missing from the manifest');
  const repository =
    !configuration.offline && (apiBase || configuration.dataSource === 'api')
      ? apiRepository(apiBase, manifest.incidentId)
      : preparedRepository(manifest.workspace);
  const packet = await repository.load(signal);
  validateWorkspaceManifest(manifest, packet);
  const assets = [manifest.terrain, ...(manifest.terrainContext ?? [])];
  const [metadata, fieldDataset, referenceDataset] = await Promise.all([
    Promise.all(
      assets.map((asset) => loadTerrainMetadata({ metadata: asset.metadata.url, grid: asset.grid.url }, signal))
    ),
    manifest.fieldData ? loadFieldDataset(manifest.fieldData, packet.datasetVersion, signal) : undefined,
    manifest.referenceData ? loadReferenceDataset(manifest.referenceData, signal) : undefined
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
      Promise.all(assets.map((asset, index) => loadTerrainGrid(metadata[index], asset.grid.url, signal))),
    fieldDataset: prepared,
    offline: configuration.offline,
    localMap: !!localMap
  };
}
