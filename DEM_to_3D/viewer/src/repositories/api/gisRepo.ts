import type { ScenarioEdit } from '../../domain/response/scenarioEdits';
import type { GeometryRecord } from '../../geo/vector/types';
import type { GisDraftPublication, GisLayerRepo, GisPublishResult, PublishedGisSnapshot } from '../contracts';
import { ApiHttpError, type ApiClient } from './apiClient';

type ApiGisLayerRow = {
  id: string;
  incidentId: string;
  ownerId: string;
  layerKind: 'kml' | 'geojson' | 'aoi' | 'drawing';
  name: string;
  visible: boolean;
  geom: GeometryRecord['feature']['geometry'];
  bbox?: number[] | null;
  properties?: Record<string, unknown>;
  version: number;
  updatedAt: string;
};

type ApiGisLayerInput = {
  id?: string;
  layerKind: 'kml' | 'geojson' | 'aoi' | 'drawing';
  name: string;
  visible: boolean;
  geom: GeometryRecord['feature']['geometry'];
  properties?: Record<string, unknown>;
  ifVersion?: number;
};

function layerKindFor(record: GeometryRecord): ApiGisLayerInput['layerKind'] {
  if (record.role === 'aoi') return 'aoi';
  if (record.source.format === 'KML') return 'kml';
  if (record.source.format === 'drawing') return 'drawing';
  return 'geojson';
}

function recordToLayerInput(record: GeometryRecord): ApiGisLayerInput {
  const properties = { ...(record.feature.properties ?? {}) };
  const rawVersion = properties.dearVersion;
  const ifVersion =
    typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion >= 1 ? rawVersion : undefined;
  return {
    id: record.id,
    layerKind: layerKindFor(record),
    name: record.name,
    visible: record.visible,
    geom: record.feature.geometry,
    properties,
    ...(ifVersion !== undefined ? { ifVersion } : {})
  };
}

function layerRowToRecord(row: ApiGisLayerRow): GeometryRecord {
  const format: GeometryRecord['source']['format'] =
    row.layerKind === 'kml' ? 'KML' : row.layerKind === 'drawing' ? 'drawing' : 'GeoJSON';
  return {
    id: row.id,
    name: row.name,
    role: row.layerKind === 'aoi' ? 'aoi' : 'reference',
    visible: row.visible,
    source: {
      name: 'API',
      format,
      importedAt: row.updatedAt
    },
    feature: {
      type: 'Feature',
      geometry: row.geom,
      properties: {
        ...(row.properties ?? {}),
        dearVersion: row.version
      }
    }
  };
}

function editToPayload(datasetVersion: string, edit: ScenarioEdit): Record<string, unknown> {
  return {
    id: edit.id,
    datasetVersion,
    changes: edit
  };
}

/**
 * Fail-closed authoritative GIS layer & publication repository.
 * Maps HTTP 409 conflicts to `'conflict'` and never writes to `localStorage` or IndexedDB.
 */
export function createApiGisRepo(client: ApiClient, getIncidentId: () => string | null): GisLayerRepo {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const requireIncidentId = (): string => {
    const id = getIncidentId();
    if (!id) throw new Error('No active incident selected');
    return id;
  };

  return {
    async read(): Promise<PublishedGisSnapshot> {
      const incidentId = requireIncidentId();
      const response = await client.json<{ items?: ApiGisLayerRow[] }>(
        `/api/v1/incidents/${encodeURIComponent(incidentId)}/gis-layers`
      );
      const items = Array.isArray(response?.items) ? response.items : [];
      const version = items.reduce((max, row) => Math.max(max, Number(row.version) || 0), 0);
      return {
        schema: 'dear-gis/v2',
        version,
        records: items.map(layerRowToRecord),
        scenarios: {},
        installedSources: []
      };
    },

    async publishDraft(draft: GisDraftPublication): Promise<GisPublishResult> {
      const incidentId = getIncidentId();
      if (!incidentId) return 'failed';

      const baseById = new Map(draft.baseRecords.map((record) => [record.id, JSON.stringify(record)]));
      const changedRecords = draft.records.filter((record) => baseById.get(record.id) !== JSON.stringify(record));
      const baseEditIds = new Set(draft.baseEdits.map((edit) => edit.id));
      const newEdits = draft.edits.filter((edit) => !baseEditIds.has(edit.id));

      try {
        await client.json(`/api/v1/incidents/${encodeURIComponent(incidentId)}/gis-publications`, {
          method: 'POST',
          json: {
            datasetVersion: draft.datasetVersion,
            layers: changedRecords.map(recordToLayerInput),
            savedRoutes: [],
            scenarioEdits: newEdits.map((edit) => editToPayload(draft.datasetVersion, edit))
          }
        });
        notify();
        return 'saved';
      } catch (error) {
        if (error instanceof ApiHttpError) {
          if (error.status === 409) return 'conflict';
          if (error.status === 403 || error.status === 422) return 'refused';
        }
        return 'failed';
      }
    },

    async saveRecords(records: GeometryRecord[], base?: GeometryRecord[]): Promise<GeometryRecord[]> {
      const incidentId = requireIncidentId();
      const baseById = base ? new Map(base.map((record) => [record.id, JSON.stringify(record)])) : null;
      const saved: GeometryRecord[] = [];
      for (const record of records) {
        if (baseById && baseById.get(record.id) === JSON.stringify(record)) {
          saved.push(record);
          continue;
        }
        const row = await client.json<ApiGisLayerRow>(
          `/api/v1/incidents/${encodeURIComponent(incidentId)}/gis-layers`,
          {
            method: 'POST',
            json: recordToLayerInput(record)
          }
        );
        saved.push(layerRowToRecord(row));
      }
      notify();
      return saved;
    },

    async saveEdits(datasetVersion: string, edits: ScenarioEdit[]): Promise<ScenarioEdit[]> {
      const incidentId = requireIncidentId();
      await client.json(`/api/v1/incidents/${encodeURIComponent(incidentId)}/gis-publications`, {
        method: 'POST',
        json: {
          datasetVersion,
          layers: [],
          savedRoutes: [],
          scenarioEdits: edits.map((edit) => editToPayload(datasetVersion, edit))
        }
      });
      notify();
      return edits;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
