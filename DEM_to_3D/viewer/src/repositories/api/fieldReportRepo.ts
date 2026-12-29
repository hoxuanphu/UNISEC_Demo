import type { GeometryRecord } from '../../geo/vector/types';
import type {
  FieldReportRepo,
  OutboxFlushSummary,
  QueuedMutationResult,
  RecordStore,
  ReportOutboxItem,
  SaveResult,
  Stored,
  StrictMutationResult
} from '../contracts';
import type { DearLocalDatabase } from '../local/database';
import { createLocalOutbox, type FieldReportTransport } from '../local/outbox';
import { ApiHttpError, type ApiClient } from './apiClient';
import type { ApiEventStream } from './eventStream';
import type { ApiMediaRepo } from './mediaRepo';

export type ApiFieldReportRepoOptions = {
  db?: DearLocalDatabase;
  mediaRepo?: ApiMediaRepo;
  eventStream?: ApiEventStream;
};

type ApiSubmissionRow = {
  id: string;
  incidentId: string;
  role: 'resident' | 'coordinator';
  kind: string;
  locationSource: 'map' | 'device' | 'photo' | 'manual' | 'community';
  accuracyM: number | null;
  observedAt: string | null;
  observedLocalTime: string | null;
  submittedAt: string;
  note: string | null;
  geom: GeometryRecord['feature']['geometry'];
  reviewStatus: 'pending' | 'checked' | 'needs-info' | 'rejected';
  version: number;
  mediaIds?: string[];
  authorId?: string;
  deviceId?: string | null;
  extra?: Record<string, unknown>;
};

const RESERVED_SUBMISSION_PROPERTIES = new Set(['dearVersion', 'dearObservation', 'dearSubmission']);

/** Synchronized with `services/api/services/media.py` `ALLOWED_MIME_BY_TYPE`. */
export const SUPPORTED_API_MEDIA_MIMES: Readonly<Record<'photo' | 'voice', ReadonlySet<string>>> = {
  photo: new Set(['image/jpeg', 'image/png', 'image/webp']),
  voice: new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-wav'])
};

function submissionRowToRecord(row: ApiSubmissionRow): GeometryRecord {
  const authorId = row.authorId ?? 'redacted';
  const extra = row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) ? row.extra : {};
  const locationCommunityId =
    typeof extra.locationCommunityId === 'string' && extra.locationCommunityId ? extra.locationCommunityId : undefined;
  const restoredExtraProps: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (key === 'locationCommunityId' || RESERVED_SUBMISSION_PROPERTIES.has(key)) continue;
    restoredExtraProps[key] = value;
  }
  const hasLocalTime = typeof row.observedLocalTime === 'string' && row.observedLocalTime.length > 0;
  const note = (row.note ?? '').slice(0, 2000);

  return {
    id: row.id,
    name: note.trim() || row.kind,
    role: 'reference',
    visible: true,
    source: {
      name: row.role === 'coordinator' ? 'Coordinator' : 'Resident',
      format: 'coordinate',
      importedAt: row.submittedAt
    },
    feature: {
      type: 'Feature',
      geometry: row.geom,
      properties: {
        ...restoredExtraProps,
        dearVersion: row.version,
        ...(Array.isArray(row.mediaIds) && row.mediaIds.length > 0 ? { dearMediaIds: row.mediaIds } : {}),
        dearObservation: {
          schema: 'field-observation/v1',
          kind: row.kind,
          note,
          observedAt: hasLocalTime ? '' : (row.observedAt ?? ''),
          ...(hasLocalTime ? { observedLocalTime: row.observedLocalTime } : {}),
          observer: authorId,
          accuracyM: row.accuracyM ?? null,
          status: 'unreviewed',
          updatedAt: row.submittedAt,
          photos: []
        },
        dearSubmission: {
          schema: 'field-submission/v1',
          authorId,
          authorName: authorId,
          ...(row.deviceId ? { deviceId: row.deviceId } : {}),
          role: row.role === 'coordinator' ? 'manager' : 'resident',
          homeCommunityId: null,
          submittedAt: row.submittedAt,
          locationSource: row.locationSource,
          ...(locationCommunityId ? { locationCommunityId } : {}),
          review: {
            status: row.reviewStatus,
            note: '',
            reviewer: '',
            reviewedAt: ''
          }
        }
      }
    }
  };
}

function recordToSubmissionBody(
  idempotencyKey: string,
  record: GeometryRecord,
  mediaIds: string[]
): Record<string, unknown> {
  const props = record.feature.properties ?? {};
  const obs = (props.dearObservation ?? {}) as Record<string, unknown>;
  const sub = (props.dearSubmission ?? {}) as Record<string, unknown>;
  const kind = typeof obs.kind === 'string' && obs.kind ? obs.kind : 'other';
  const locationSource = typeof sub.locationSource === 'string' && sub.locationSource ? sub.locationSource : 'device';
  const accuracyM = typeof obs.accuracyM === 'number' && Number.isFinite(obs.accuracyM) ? obs.accuracyM : null;
  const rawObservedLocalTime =
    typeof obs.observedLocalTime === 'string' && obs.observedLocalTime ? obs.observedLocalTime : null;
  const rawObservedAt = typeof obs.observedAt === 'string' && obs.observedAt ? obs.observedAt : null;
  const observedLocalTime = rawObservedLocalTime;
  const observedAt = observedLocalTime ? null : rawObservedAt;
  const note = typeof obs.note === 'string' ? obs.note : null;
  const deviceId = typeof sub.deviceId === 'string' && sub.deviceId ? sub.deviceId : null;
  const extra: Record<string, unknown> = {};
  if (typeof sub.locationCommunityId === 'string' && sub.locationCommunityId) {
    extra.locationCommunityId = sub.locationCommunityId;
  }
  for (const [key, value] of Object.entries(props)) {
    if (RESERVED_SUBMISSION_PROPERTIES.has(key) || !key.startsWith('dear') || value === undefined) continue;
    extra[key] = value;
  }

  return {
    idempotencyKey,
    ...(deviceId ? { deviceId } : {}),
    kind,
    locationSource,
    accuracyM,
    observedAt,
    observedLocalTime,
    note,
    geom: record.feature.geometry,
    mediaIds,
    ...(Object.keys(extra).length > 0 ? { extra } : {})
  };
}

/**
 * Field report repository combining an IndexedDB outbox for offline-queueable
 * citizen submissions/SOS with strictly online, fail-closed coordinator review.
 */
export function createApiFieldReportRepo(
  client: ApiClient,
  getIncidentId: () => string | null,
  options: ApiFieldReportRepoOptions = {}
): FieldReportRepo {
  const outbox = createLocalOutbox({ db: options.db });
  const mediaRepo = options.mediaRepo;
  const eventStream = options.eventStream;
  const uploadedServerMediaIds = new Map<string, string>();
  const signalRefreshers = new Set<() => void>();

  const notifySignalRefresh = () => {
    for (const refresher of signalRefreshers) refresher();
  };

  const uploadLocalMediaForItems = async (
    items: ReportOutboxItem[],
    activeSessionId: string
  ): Promise<{
    verifiedLocalIds: Set<string>;
    transientFailedLocalIds: Set<string>;
    permanentRejectedLocalIds: Set<string>;
  }> => {
    const verifiedLocalIds = new Set<string>();
    const transientFailedLocalIds = new Set<string>();
    const permanentRejectedLocalIds = new Set<string>();
    if (!mediaRepo) return { verifiedLocalIds, transientFailedLocalIds, permanentRejectedLocalIds };

    // Hydrate in-memory cache from durable IndexedDB serverMediaIds so reloads never re-upload (BE-04-02).
    for (const item of items) {
      if (item.serverMediaIds) {
        for (const [localId, serverId] of Object.entries(item.serverMediaIds)) {
          if (localId && serverId) uploadedServerMediaIds.set(localId, serverId);
        }
      }
    }

    const attempted = new Set<string>();
    for (const item of items) {
      if (item.sessionId !== activeSessionId || item.status === 'stale-session') continue;
      const alreadyAttached = new Set(item.attachedMediaIds ?? []);
      for (const localId of item.mediaIds ?? []) {
        const persistedServerId = item.serverMediaIds?.[localId] ?? uploadedServerMediaIds.get(localId);
        if (alreadyAttached.has(localId) || persistedServerId) {
          if (persistedServerId && item.serverMediaIds?.[localId] !== persistedServerId) {
            await outbox.recordServerMediaId(item.id, localId, persistedServerId);
          }
          verifiedLocalIds.add(localId);
          continue;
        }
        if (attempted.has(localId)) continue;
        attempted.add(localId);
        try {
          const meta = await mediaRepo.getMeta(localId);
          if (!meta || meta.verificationStatus === 'preview_only') continue;
          const blob = await mediaRepo.getBlob(localId);
          if (!blob) continue;
          const uploaded = await mediaRepo.uploadVerified(meta, blob);
          if (uploaded.status === 'verified') {
            uploadedServerMediaIds.set(localId, uploaded.mediaId);
            await outbox.recordServerMediaId(item.id, localId, uploaded.mediaId);
            verifiedLocalIds.add(localId);
          } else if (uploaded.status === 'pending') {
            transientFailedLocalIds.add(localId);
          } else if (uploaded.status === 'rejected') {
            permanentRejectedLocalIds.add(localId);
          }
        } catch (error) {
          // Permanent client rejections (400/403/413/422) surface as non-retryable failures;
          // transient network/5xx errors retry with exponential backoff once connectivity recovers.
          const permanentRejection =
            error instanceof ApiHttpError &&
            (error.status === 400 || error.status === 403 || error.status === 413 || error.status === 422);
          if (permanentRejection) {
            permanentRejectedLocalIds.add(localId);
          } else {
            transientFailedLocalIds.add(localId);
          }
        }
      }
    }
    return { verifiedLocalIds, transientFailedLocalIds, permanentRejectedLocalIds };
  };

  return {
    signalsStore(_datasetVersion: string, decode: (text: string) => GeometryRecord[]): RecordStore<GeometryRecord[]> {
      let current: Stored<GeometryRecord[]> = { value: [], error: false, loading: true };
      const listeners = new Set<() => void>();
      let controller: AbortController | null = null;
      let unsubEvents: (() => void) | null = null;

      const emit = (next: Stored<GeometryRecord[]>) => {
        current = next;
        for (const listener of listeners) listener();
      };

      const fetchSignals = async () => {
        const incidentId = getIncidentId();
        if (!incidentId) return;
        controller?.abort();
        controller = new AbortController();
        try {
          const rows = await client.json<ApiSubmissionRow[]>(
            `/api/v1/incidents/${encodeURIComponent(incidentId)}/submissions`,
            { signal: controller.signal }
          );
          const records = Array.isArray(rows) ? rows.map(submissionRowToRecord) : [];
          const decoded = decode(JSON.stringify(records));
          emit({ value: decoded, error: false });
        } catch (error) {
          if (controller?.signal.aborted) return;
          void error;
          emit({ value: current.value, error: true });
        }
      };

      const refresh = () => {
        void fetchSignals();
      };

      return {
        snapshot: () => current,
        subscribe(listener) {
          listeners.add(listener);
          if (listeners.size === 1) {
            signalRefreshers.add(refresh);
            void fetchSignals();
            if (eventStream && !unsubEvents) {
              unsubEvents = eventStream.subscribeEvents((event) => {
                if (
                  event.type === 'submission.created' ||
                  event.type === 'submission.updated' ||
                  event.type === 'submission.reviewed'
                ) {
                  void fetchSignals();
                }
              });
            }
          }
          return () => {
            listeners.delete(listener);
            if (!listeners.size) {
              signalRefreshers.delete(refresh);
              unsubEvents?.();
              unsubEvents = null;
              controller?.abort();
              controller = null;
            }
          };
        },
        update: async () => 'refused',
        clear: async () => 'refused'
      };
    },

    async enqueueReport(item: Omit<ReportOutboxItem, 'status' | 'attempts'>): Promise<QueuedMutationResult> {
      if (mediaRepo && item.mediaIds?.length) {
        for (const localId of item.mediaIds) {
          const meta = await mediaRepo.getMeta(localId);
          if (!meta || meta.verificationStatus === 'preview_only') continue;
          const allowed = SUPPORTED_API_MEDIA_MIMES[meta.mediaType];
          const normalizedMime = (meta.mime || '').split(';')[0].trim().toLowerCase();
          if (!allowed || !allowed.has(normalizedMime)) {
            return 'refused';
          }
        }
      }
      return outbox.enqueue(item);
    },

    listOutbox: (incidentVersion: string, ownerId: string): Promise<ReportOutboxItem[]> =>
      outbox.list(incidentVersion, ownerId),

    discardOutbox: (id: string): Promise<SaveResult> => outbox.discard(id),

    async flushOutbox(incidentVersion: string, ownerId: string, activeSessionId: string): Promise<OutboxFlushSummary> {
      const incidentId = getIncidentId();
      if (!incidentId) return { synced: [], deferred: [], failed: [] };

      const pendingItems = await outbox.list(incidentVersion, ownerId);
      const { verifiedLocalIds, transientFailedLocalIds, permanentRejectedLocalIds } = await uploadLocalMediaForItems(
        pendingItems,
        activeSessionId
      );

      const transport: FieldReportTransport = {
        async send(payload) {
          const mappedMediaIds = payload.mediaIds
            .map((id) => payload.serverMediaIds?.[id] ?? uploadedServerMediaIds.get(id) ?? id)
            .filter((id) => !!id);
          try {
            const response = await client.json<{ id?: string }>(
              `/api/v1/incidents/${encodeURIComponent(incidentId)}/submissions`,
              {
                method: 'POST',
                json: recordToSubmissionBody(payload.idempotencyKey, payload.record, mappedMediaIds)
              }
            );
            return { status: 'saved', serverId: response?.id };
          } catch (error) {
            if (
              error instanceof ApiHttpError &&
              (error.status === 400 || error.status === 403 || error.status === 409 || error.status === 422)
            ) {
              return { status: 'refused' };
            }
            return { status: 'failed' };
          }
        },
        async attachMedia({ serverId, mediaId, idempotencyKey, serverMediaIds }) {
          const serverMediaId = serverMediaIds?.[mediaId] ?? uploadedServerMediaIds.get(mediaId) ?? mediaId;
          try {
            await client.json(`/api/v1/submissions/${encodeURIComponent(serverId)}/media`, {
              method: 'POST',
              json: { idempotencyKey, mediaId: serverMediaId }
            });
            return 'saved';
          } catch (error) {
            if (
              error instanceof ApiHttpError &&
              (error.status === 400 || error.status === 403 || error.status === 409 || error.status === 422)
            ) {
              return 'refused';
            }
            return 'failed';
          }
        }
      };

      const summary = await outbox.flush(incidentVersion, ownerId, activeSessionId, transport, {
        ...(mediaRepo ? { verifiedMediaIds: verifiedLocalIds, waitForMedia: true } : {}),
        allowMinimalSos: true
      });
      if ((transientFailedLocalIds.size > 0 || permanentRejectedLocalIds.size > 0) && summary.deferred.length > 0) {
        const itemsById = new Map(pendingItems.map((item) => [item.id, item]));
        const stillDeferred: string[] = [];
        const rejectedIds: string[] = [];
        for (const id of summary.deferred) {
          const item = itemsById.get(id);
          const hasTransientMediaFailure =
            !!item &&
            item.sessionId === activeSessionId &&
            (item.mediaIds ?? []).some((localId) => transientFailedLocalIds.has(localId));
          const hasPermanentMediaRejection =
            !!item &&
            item.sessionId === activeSessionId &&
            (item.mediaIds ?? []).some((localId) => permanentRejectedLocalIds.has(localId));
          if (hasPermanentMediaRejection) {
            await outbox.markRejected(id, 'media-rejected');
            rejectedIds.push(id);
            stillDeferred.push(id);
          } else if (hasTransientMediaFailure) {
            if (!summary.failed.includes(id)) summary.failed.push(id);
          } else {
            stillDeferred.push(id);
          }
        }
        summary.deferred = stillDeferred;
        if (rejectedIds.length > 0) summary.rejected = rejectedIds;
      }
      if (summary.synced.length > 0) notifySignalRefresh();
      return summary;
    },

    async reviewReport(id: string, status: string, note: string, ifVersion: number): Promise<StrictMutationResult> {
      if (!id || !Number.isInteger(ifVersion) || ifVersion < 1) return 'refused';
      try {
        await client.json(`/api/v1/submissions/${encodeURIComponent(id)}/review`, {
          method: 'PATCH',
          json: { status, note, ifVersion }
        });
        notifySignalRefresh();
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
