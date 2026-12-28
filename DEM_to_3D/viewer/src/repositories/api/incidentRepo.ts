import { validateIncidentPacket, type IncidentPacket } from '../../data/incidentPacket';
import type { IncidentRepo, IncidentRevisionSummary, StrictMutationResult } from '../contracts';
import { ApiHttpError, type ApiClient } from './apiClient';

export interface ApiIncidentRepo extends IncidentRepo {
  listRevisions(signal?: AbortSignal): Promise<IncidentRevisionSummary[]>;
}

/**
 * Authenticated incident workspace repository.
 * Fails closed on network, auth, and optimistic revision conflicts.
 */
export function createApiIncidentRepo(client: ApiClient, getIncidentId: () => string | null): ApiIncidentRepo {
  const requireIncidentId = (): string => {
    const id = getIncidentId();
    if (!id) throw new Error('No active incident selected');
    return id;
  };

  return {
    async load(signal?: AbortSignal): Promise<IncidentPacket> {
      const incidentId = requireIncidentId();
      const raw = await client.json<unknown>(`/api/v1/incidents/${encodeURIComponent(incidentId)}/workspace`, {
        signal
      });
      return validateIncidentPacket(raw);
    },
    async listRevisions(signal?: AbortSignal): Promise<IncidentRevisionSummary[]> {
      const incidentId = requireIncidentId();
      const rows = await client.json<IncidentRevisionSummary[]>(
        `/api/v1/incidents/${encodeURIComponent(incidentId)}/revisions`,
        { signal }
      );
      return Array.isArray(rows) ? rows : [];
    },
    async publishRevision(expectedHazardRevision: number): Promise<StrictMutationResult> {
      const incidentId = getIncidentId();
      if (!incidentId) return 'failed';
      if (!Number.isInteger(expectedHazardRevision) || expectedHazardRevision < 1) return 'refused';
      try {
        await client.json(`/api/v1/incidents/${encodeURIComponent(incidentId)}/revisions/publish`, {
          method: 'POST',
          json: { expectedHazardRevision }
        });
        return 'saved';
      } catch (error) {
        if (error instanceof ApiHttpError && (error.status === 403 || error.status === 409 || error.status === 422)) {
          return 'refused';
        }
        return 'failed';
      }
    }
  };
}
