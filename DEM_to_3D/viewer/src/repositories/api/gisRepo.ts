import type { ScenarioEdit } from '../../domain/response/scenarioEdits';
import type { GeometryRecord } from '../../geo/vector/types';
import type { GisDraftPublication, GisLayerRepo, GisPublishResult, PublishedGisSnapshot } from '../contracts';
import { ApiHttpError, type ApiClient } from './apiClient';
import type { ApiEventStream } from './eventStream';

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

export type ApiGisRepoOptions = {
  canReadGis?: () => boolean;
  eventStream?: ApiEventStream;
};

export interface ApiGisLayerRepo extends GisLayerRepo {
  reset(): void;
}

/**
 * Fail-closed authoritative GIS layer & publication repository.
 * Maps HTTP 409 conflicts to `'conflict'` and never writes to `localStorage` or IndexedDB.
 */
export function createApiGisRepo(
  client: ApiClient,
  getIncidentId: () => string | null,
  options: ApiGisRepoOptions = {}
): ApiGisLayerRepo {
  const eventStream = options.eventStream;
  const listeners = new Set<() => void>();
  const publishedEditIdsByVersion = new Map<string, Set<string>>();
  let unsubEvents: (() => void) | null = null;
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const getPublishedEditIds = (datasetVersion: string): Set<string> => {
    let set = publishedEditIdsByVersion.get(datasetVersion);
    if (!set) {
      set = new Set<string>();
      publishedEditIdsByVersion.set(datasetVersion, set);
    }
    return set;
  };

  const requireIncidentId = (): string => {
    const id = getIncidentId();
    if (!id) throw new Error('No active incident selected');
    return id;
  };

  return {
    async read(signal?: AbortSignal): Promise<PublishedGisSnapshot> {
      const incidentId = requireIncidentId();
      if (options.canReadGis && !options.canReadGis()) {
        return {
          schema: 'dear-gis/v2',
          version: 0,
          records: [],
          scenarios: {},
          installedSources: []
        };
      }
      const response = await client.json<{ items?: ApiGisLayerRow[] }>(
        `/api/v1/incidents/${encodeURIComponent(incidentId)}/gis-layers`,
        signal ? { signal } : {}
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

      const nextRecordIds = new Set(draft.records.map((record) => record.id));
      if (draft.baseRecords.some((record) => !nextRecordIds.has(record.id))) {
        return 'refused';
      }

      const baseById = new Map(draft.baseRecords.map((record) => [record.id, JSON.stringify(record)]));
      const changedRecords = draft.records.filter((record) => baseById.get(record.id) !== JSON.stringify(record));
      const baseEditIds = new Set(draft.baseEdits.map((edit) => edit.id));
      const publishedIds = publishedEditIdsByVersion.get(draft.datasetVersion);
      const newEdits = draft.edits.filter((edit) => !baseEditIds.has(edit.id) && !publishedIds?.has(edit.id));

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
        if (newEdits.length > 0) {
          const updatedIds = getPublishedEditIds(draft.datasetVersion);
          for (const edit of newEdits) updatedIds.add(edit.id);
        }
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
      const publishedIds = publishedEditIdsByVersion.get(datasetVersion);
      const unseenEdits = edits.filter((edit) => !publishedIds?.has(edit.id));
      if (unseenEdits.length === 0) return edits;
      await client.json(`/api/v1/incidents/${encodeURIComponent(incidentId)}/gis-publications`, {
        method: 'POST',
        json: {
          datasetVersion,
          layers: [],
          savedRoutes: [],
          scenarioEdits: unseenEdits.map((edit) => editToPayload(datasetVersion, edit))
        }
      });
      const updatedIds = getPublishedEditIds(datasetVersion);
      for (const edit of unseenEdits) updatedIds.add(edit.id);
      notify();
      return edits;
    },

    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1 && eventStream && !unsubEvents) {
        unsubEvents = eventStream.subscribeEvents((event) => {
          if (event.type === 'gis.published' || event.type === 'revision.published') {
            notify();
          }
        });
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          unsubEvents?.();
          unsubEvents = null;
        }
      };
    },

    reset() {
      publishedEditIdsByVersion.clear();
      notify();
    }
  };
}
