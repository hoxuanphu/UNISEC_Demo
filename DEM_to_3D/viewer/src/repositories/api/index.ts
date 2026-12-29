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
  const getIncidentCrs = () => {
    const session = auth.snapshot().session;
    const incidentId = getIncidentId();
    return session?.incidents.find((item) => item.id === incidentId)?.defaultCrs || 'EPSG:32648';
  };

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
    mediaRepo: media,
    eventStream
  });
  const getActiveRoles = (): Set<string> => {
    const roles = new Set<string>();
    const session = auth.snapshot().session;
    const incidentId = getIncidentId();
    if (!session || !incidentId) return roles;
    const inc = session.incidents.find((item) => item.id === incidentId);
    for (const role of inc?.roles ?? []) roles.add(role);
    for (const membership of session.user.memberships ?? []) {
      if (membership.incidentId === incidentId) roles.add(membership.role);
    }
    return roles;
  };
  const gisReadRoles = new Set(['coordinator', 'rs_reviewer', 'admin']);
  const canReadGis = () => {
    const session = auth.snapshot().session;
    if (!session) return false;
    if (session.user.isAdmin) return true;
    return [...getActiveRoles()].some((role) => gisReadRoles.has(role));
  };
  const gis = createApiGisRepo(auth.client, getIncidentId, { canReadGis, eventStream });
  const landslides = createApiLandslideRepo(auth.client, getIncidentId);
  const privilegedRoles = new Set(['coordinator', 'rescue_team', 'rs_reviewer', 'admin']);
  const isResidentOnly = () => {
    const session = auth.snapshot().session;
    if (!session || session.user.isAdmin) return false;
    const roles = getActiveRoles();
    return roles.has('resident') && ![...roles].some((role) => privilegedRoles.has(role));
  };

  const ops = createApiOpsRepo(auth.client, getIncidentId, {
    eventStream,
    fieldReports,
    getIncidentCrs,
    isResidentOnly
  });

  const connectionListeners = new Set<() => void>();
  const notifyConnection = () => {
    for (const listener of connectionListeners) listener();
  };

  let lastUserId = '';
  let lastIncidentId = '';
  let lastAccessToken = '';
  const syncStreamLifecycle = () => {
    const session = auth.snapshot().session;
    const incidentId = getIncidentId();
    if (!session || !incidentId) {
      if (lastUserId !== '' || lastIncidentId !== '' || lastAccessToken !== '') {
        lastUserId = '';
        lastIncidentId = '';
        lastAccessToken = '';
        ops.reset?.();
        gis.reset();
        eventStream.reset();
      }
      return;
    }
    const changedUserOrIncident = session.user.id !== lastUserId || incidentId !== lastIncidentId;
    if (changedUserOrIncident) {
      lastUserId = session.user.id;
      lastIncidentId = incidentId;
      lastAccessToken = session.accessToken;
      ops.reset?.();
      gis.reset();
      eventStream.reset();
      eventStream.start();
    } else if (session.accessToken !== lastAccessToken) {
      lastAccessToken = session.accessToken;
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
export { createApiOpsRepo, mapGuidanceRow, mapOrderV2ToCompat } from './opsRepo';
export { createApiPublicAlertsRepo } from './publicAlertsRepo';
