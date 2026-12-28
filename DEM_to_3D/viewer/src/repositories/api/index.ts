import type { RepositoryConnection, WorkspaceRepositories } from '../contracts';
import type { DearLocalDatabase } from '../local/database';
import { createApiAuthRepo, type ApiAuthRepo } from './authRepo';
import { createApiEventStream, type ApiEventStream } from './eventStream';
import { createApiFieldReportRepo } from './fieldReportRepo';
import { createApiGisRepo } from './gisRepo';
import { createApiIncidentRepo } from './incidentRepo';
import { createApiLandslideRepo } from './landslideRepo';
import { createApiMediaRepo } from './mediaRepo';
import { createApiOpsRepo } from './opsRepo';
import { createApiPublicAlertsRepo } from './publicAlertsRepo';

export type ApiRepositoriesOptions = {
  baseUrl: string;
  incidentId?: string;
  fetchImpl?: typeof fetch;
  authStorage?: Storage | null;
  db?: DearLocalDatabase;
  publicPollIntervalMs?: number;
};

export interface ApiWorkspaceRepositories extends WorkspaceRepositories {
  readonly auth: ApiAuthRepo;
  readonly eventStream: ApiEventStream;
}

/**
 * Full authoritative API repository suite wired to a single `ApiAuthRepo` client
 * and a fetch-based `ApiEventStream` whose lifecycle follows authenticated incident state.
 */
export function createApiRepositories(options: ApiRepositoriesOptions): ApiWorkspaceRepositories {
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
  const auth = createApiAuthRepo({
    baseUrl,
    fetchImpl: options.fetchImpl,
    storage:
      options.authStorage !== undefined
        ? options.authStorage
        : typeof sessionStorage !== 'undefined'
          ? sessionStorage
          : null
  });

  const getIncidentId = () => auth.snapshot().session?.activeIncidentId ?? options.incidentId ?? null;

  const eventStream = createApiEventStream({
    baseUrl,
    getToken: () => auth.getAccessToken(),
    getIncidentId,
    fetchImpl: options.fetchImpl,
    onUnauthorized: () => auth.refreshAccessToken()
  });

  const incidents = createApiIncidentRepo(auth.client, getIncidentId);
  const publicAlerts = createApiPublicAlertsRepo(auth.client, getIncidentId, {
    pollIntervalMs: options.publicPollIntervalMs
  });
  const media = createApiMediaRepo(auth.client, getIncidentId, options.db);
  const fieldReports = createApiFieldReportRepo(auth.client, getIncidentId, {
    db: options.db,
    mediaRepo: media
  });
  const gis = createApiGisRepo(auth.client, getIncidentId);
  const landslides = createApiLandslideRepo(auth.client, getIncidentId);
  const ops = createApiOpsRepo(auth.client, getIncidentId, {
    eventStream,
    fieldReports
  });

  const connectionListeners = new Set<() => void>();
  const notifyConnection = () => {
    for (const listener of connectionListeners) listener();
  };

  let lastStreamKey = '';
  const syncStreamLifecycle = () => {
    const session = auth.snapshot().session;
    const incidentId = getIncidentId();
    if (!session || !incidentId) {
      if (lastStreamKey !== '') {
        lastStreamKey = '';
        eventStream.stop();
      }
      return;
    }
    const nextKey = `${session.user.id}|${incidentId}|${session.accessToken}`;
    const prevParts = lastStreamKey.split('|');
    const changedIncidentOrUser = prevParts[0] !== session.user.id || prevParts[1] !== incidentId;
    if (changedIncidentOrUser) {
      lastStreamKey = nextKey;
      eventStream.restart();
    } else if (nextKey !== lastStreamKey) {
      lastStreamKey = nextKey;
      eventStream.start();
    }
  };

  auth.subscribe(() => {
    syncStreamLifecycle();
    notifyConnection();
  });
  eventStream.subscribeStatus(notifyConnection);
  syncStreamLifecycle();

  const connection: RepositoryConnection = {
    mode: 'api',
    status: () => eventStream.status(),
    sessionId: () => {
      const session = auth.snapshot().session;
      const incidentId = getIncidentId();
      return session && incidentId ? `${session.user.id}:${incidentId}` : '';
    },
    lastSyncedAt: () => eventStream.lastSyncedAt() ?? ops.dispatch.lastSyncedAt?.() ?? null,
    subscribe(listener) {
      connectionListeners.add(listener);
      return () => {
        connectionListeners.delete(listener);
      };
    }
  };

  return {
    connection,
    ops,
    publicAlerts,
    auth,
    incidents,
    fieldReports,
    media,
    gis,
    landslides,
    eventStream
  };
}

export { createApiClient, ApiHttpError, resolveApiUrl } from './apiClient';
export { createApiAuthRepo } from './authRepo';
export { createApiEventStream, type ApiEventStream, type RealtimeEvent } from './eventStream';
export { createApiFieldReportRepo } from './fieldReportRepo';
export { createApiGisRepo } from './gisRepo';
export { createApiIncidentRepo } from './incidentRepo';
export { createApiLandslideRepo } from './landslideRepo';
export { createApiMediaRepo } from './mediaRepo';
export { createApiOpsRepo } from './opsRepo';
export { createApiPublicAlertsRepo } from './publicAlertsRepo';
