import { landslideAreaKey, type AreaSource, type LandslideArea } from '../../domain/landslides/landslideAreas';
import type { GeometryRecord } from '../../geo/vector/types';
import type { LandslideRepo, StrictMutationResult } from '../contracts';
import { ApiHttpError, type ApiClient } from './apiClient';

type ApiRoadLink = {
  id?: string;
  roadId: string;
  networkVersion?: string;
  relation: 'threatens' | 'affected';
  fromM: number;
  toM: number;
};

type ApiLandslideRow = {
  id: string;
  incidentId: string;
  version: number;
  name: string;
  state: 'potential' | 'occurred';
  part: 'source' | 'runout' | 'deposit' | 'undifferentiated';
  reviewStatus: 'unreviewed' | 'reviewed' | 'field-checked';
  reviewerId: string | null;
  reviewedAt: string | null;
  sources: AreaSource[];
  basis: string | null;
  imageReference: string | null;
  geom: GeometryRecord['feature']['geometry'];
  submissionIds: string[];
  roadLinks: ApiRoadLink[];
  updatedAt: string;
};

function rowToRecord(row: ApiLandslideRow, datasetVersion: string): GeometryRecord {
  const area: LandslideArea = {
    schema: 'landslide-area/v1',
    state: row.state,
    part: row.part,
    review: row.reviewStatus,
    reviewer: row.reviewerId ?? '',
    reviewedAt: row.reviewedAt ?? '',
    sources: Array.isArray(row.sources) ? row.sources : [],
    basis: row.basis ?? '',
    observedAt: '',
    imageReference: row.imageReference ?? '',
    imageResolutionM: null,
    boundaryAccuracyM: null,
    observationIds: Array.isArray(row.submissionIds) ? row.submissionIds : [],
    networkVersion: row.roadLinks[0]?.networkVersion ?? datasetVersion,
    roadLinks: (row.roadLinks ?? []).map((link) => ({
      roadId: link.roadId,
      relation: link.relation,
      fromM: link.fromM,
      toM: link.toM
    })),
    mappedAt: row.updatedAt,
    updatedAt: row.updatedAt
  };

  return {
    id: row.id,
    name: row.name,
    role: 'reference',
    visible: true,
    source: { name: 'API', format: 'drawing', importedAt: row.updatedAt },
    feature: {
      type: 'Feature',
      geometry: row.geom,
      properties: {
        name: row.name,
        dearVersion: row.version,
        [landslideAreaKey]: area
      }
    }
  };
}

function recordToPayload(datasetVersion: string, record: GeometryRecord): Record<string, unknown> | null {
  const rawArea = record.feature.properties?.[landslideAreaKey];
  const area = (typeof rawArea === 'string' ? JSON.parse(rawArea) : rawArea) as Partial<LandslideArea> | undefined;
  if (!area || !area.state || !area.part) return null;

  const roadLinks: Array<Record<string, unknown>> = [];
  if (Array.isArray(area.roadLinks)) {
    for (const link of area.roadLinks) {
      if (
        typeof link.fromM !== 'number' ||
        typeof link.toM !== 'number' ||
        !Number.isFinite(link.fromM) ||
        !Number.isFinite(link.toM) ||
        link.fromM < 0 ||
        link.toM < link.fromM
      ) {
        return null;
      }
      roadLinks.push({
        roadId: link.roadId,
        networkVersion: area.networkVersion || datasetVersion,
        relation: link.relation,
        fromM: link.fromM,
        toM: link.toM
      });
    }
  }

  return {
    name: record.name,
    state: area.state,
    part: area.part,
    reviewStatus: area.review ?? 'unreviewed',
    sources: Array.isArray(area.sources) ? area.sources : [],
    basis: typeof area.basis === 'string' ? area.basis : null,
    imageReference: typeof area.imageReference === 'string' && area.imageReference ? area.imageReference : null,
    geom: record.feature.geometry,
    submissionIds: Array.isArray(area.observationIds) ? area.observationIds : [],
    roadLinks
  };
}

/**
 * Fail-closed authoritative landslide repository with optimistic locking (`ifVersion`).
 * Requires `expectedVersion` on both PATCH updates and DELETE removals.
 * Never writes to `localStorage` or IndexedDB.
 */
export function createApiLandslideRepo(client: ApiClient, getIncidentId: () => string | null): LandslideRepo {
  return {
    async list(datasetVersion: string): Promise<GeometryRecord[]> {
      const incidentId = getIncidentId();
      if (!incidentId) throw new Error('No active incident selected');
      const response = await client.json<{ items?: ApiLandslideRow[] }>(
        `/api/v1/incidents/${encodeURIComponent(incidentId)}/landslides`
      );
      const items = Array.isArray(response?.items) ? response.items : [];
      return items.map((row) => rowToRecord(row, datasetVersion));
    },

    async save(
      datasetVersion: string,
      record: GeometryRecord,
      expectedVersion?: number
    ): Promise<StrictMutationResult> {
      const incidentId = getIncidentId();
      if (!incidentId) return 'failed';
      let payload: Record<string, unknown> | null;
      try {
        payload = recordToPayload(datasetVersion, record);
      } catch {
        return 'refused';
      }
      if (!payload) return 'refused';

      try {
        if (expectedVersion !== undefined) {
          if (!Number.isInteger(expectedVersion) || expectedVersion < 1) return 'refused';
          await client.json(`/api/v1/landslides/${encodeURIComponent(record.id)}`, {
            method: 'PATCH',
            json: { ifVersion: expectedVersion, ...payload }
          });
        } else {
          await client.json(`/api/v1/incidents/${encodeURIComponent(incidentId)}/landslides`, {
            method: 'POST',
            json: payload
          });
        }
        return 'saved';
      } catch (error) {
        if (error instanceof ApiHttpError && (error.status === 403 || error.status === 409 || error.status === 422)) {
          return 'refused';
        }
        return 'failed';
      }
    },

    async remove(_datasetVersion: string, id: string, expectedVersion?: number): Promise<StrictMutationResult> {
      if (!id || expectedVersion === undefined || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
        return 'refused';
      }
      try {
        await client.json(
          `/api/v1/landslides/${encodeURIComponent(id)}?ifVersion=${encodeURIComponent(String(expectedVersion))}`,
          { method: 'DELETE' }
        );
        return 'saved';
      } catch (error) {
        if (
          error instanceof ApiHttpError &&
          (error.status === 403 || error.status === 404 || error.status === 409 || error.status === 422)
        ) {
          return 'refused';
        }
        return 'failed';
      }
    }
  };
}
