import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GeometryRecord } from '../../geo/vector/types';
import type { Locale } from '../../types/dear';
import type { OutboxFlushSummary, QueuedMutationResult, ReportOutboxItem } from '../../repositories/contracts';
import { createLocalOutbox, migrateLegacyPendingSos } from '../../repositories/local/outbox';
import { useRepositories, useRepositoryConnection } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { submissionOf } from '../access/submissions';
import { restoreGeometryRecords } from '../geodata/geometrySession';
import { observationKey, observationOf } from '../observations/model';

const decodeSignals = (text: string) =>
  restoreGeometryRecords(JSON.parse(text)).filter((r) => !!submissionOf(r) && !!observationOf(r));

/**
 * Strip photo previews and voice recordings before transmitting to the localhost Drill RAM server.
 * Local imports, high-res Blobs, media previews and saved routes always stay on the device.
 */
export function stripMediaForDrill(record: GeometryRecord): GeometryRecord | null {
  const observation = observationOf(record);
  if (!observation) return null;
  return {
    ...record,
    feature: {
      ...record.feature,
      properties: {
        ...record.feature.properties,
        [observationKey]: { ...observation, photos: [], voice: undefined }
      }
    }
  };
}

/**
 * Compute when the outbox scheduler should run the next retry attempt:
 * - Bounded exponential backoff (3 s -> 6 s -> 12 s -> 24 s -> max 30 s) if any send or transient media upload failed;
 * - Just after the earliest active lease expires if an item was blocked by a closed/sibling tab's lease;
 * - `null` when no automatic retry is needed.
 */
export function computeOutboxRetryDelayMs(
  summary: OutboxFlushSummary,
  nowMs: number = Date.now(),
  retryAttempt: number = 0
): number | null {
  const needsBackoffRetry = summary.failed.length > 0 || (summary.mediaRetryPending?.length ?? 0) > 0;
  let delay: number | null = needsBackoffRetry
    ? Math.min(30_000, 3000 * 2 ** Math.max(0, Math.floor(retryAttempt)))
    : null;
  if (summary.nextLeaseExpiryMs !== undefined) {
    const leaseWait = Math.max(250, summary.nextLeaseExpiryMs - nowMs + 200);
    delay = delay === null ? leaseWait : Math.min(delay, leaseWait);
  }
  return delay;
}

/**
 * Select ONLY stale-session items to discard when clearing old unsent drafts.
 * Active items belonging to the current session are never included even if `queueError` is set.
 */
export function selectStaleDiscardIds(
  items: ReadonlyArray<Pick<ReportOutboxItem, 'id' | 'sessionId'>>,
  activeSessionId: string
): string[] {
  if (!activeSessionId) return [];
  return items.filter((item) => item.sessionId !== activeSessionId).map((item) => item.id);
}

/** Truthful delivery message for a field report fallback queue attempt in Drill mode. */
export function drillSubmitStatusMessage(queueResult: QueuedMutationResult, locale: Locale): string {
  if (queueResult === 'queued' || queueResult === 'saved') {
    return locale === 'vi' ? 'Đã lưu cục bộ và xếp hàng chờ đồng bộ.' : 'Saved locally and queued for sync.';
  }
  return locale === 'vi'
    ? 'Đã lưu trên máy nhưng chưa xếp được vào hàng đợi đồng bộ.'
    : 'Saved on this device, but could not queue for sync.';
}

/** Truthful delivery message for a field report or SOS submission attempt in API mode. */
export function apiSubmitStatusMessage(result: QueuedMutationResult, locale: Locale): string {
  if (result === 'saved') {
    return locale === 'vi'
      ? 'Đã gửi báo cáo lên máy chủ, chờ kiểm tra.'
      : 'Report submitted to server, awaiting review.';
  }
  if (result === 'queued') {
    return locale === 'vi'
      ? 'Đã xếp hàng cục bộ, chưa xác nhận máy chủ.'
      : 'Queued locally; awaiting server confirmation.';
  }
  return locale === 'vi'
    ? 'Không thể gửi hoặc xếp hàng báo cáo. Chưa lưu dữ liệu — vui lòng thử lại.'
    : 'Could not submit or queue the report. Nothing was saved — please try again.';
}

/**
 * Merge incoming Drill briefs into the local record view by ID, always preferring the full local
 * record (preserving on-device photos/voice) and never importing a stripped brief as a duplicate.
 */
export function mergeDrillSignals(
  localRecords: GeometryRecord[],
  incomingSignals: GeometryRecord[],
  coordinator: boolean,
  owner: string
): GeometryRecord[] {
  const known = new Set(localRecords.map((r) => r.id));
  const incoming = incomingSignals.filter(
    (r) =>
      !known.has(r.id) &&
      (coordinator ||
        submissionOf(r)?.authorId === owner ||
        ['water', 'suspected-landslide', 'road-damage'].includes(observationOf(r)?.kind ?? ''))
  );
  return [...localRecords, ...incoming];
}

function extractMediaIds(record: GeometryRecord): string[] {
  const observation = observationOf(record);
  if (!observation) return [];
  const ids: string[] = [];
  for (const photo of observation.photos ?? []) {
    if (photo?.id) ids.push(photo.id);
  }
  if (observation.voice?.id) ids.push(observation.voice.id);
  return ids;
}

export function useDrillSignals(version: string, records: GeometryRecord[], coordinator = false, owner = '') {
  const { ops, connection, fieldReports } = useRepositories();
  const { isDrill, isApi, online, sessionId: session } = useRepositoryConnection();
  const isLive = isDrill || isApi;
  const store = useMemo(
    () =>
      isApi && fieldReports ? fieldReports.signalsStore(version, decodeSignals) : ops.signals(version, decodeSignals),
    [isApi, fieldReports, ops, version]
  );
  const { value } = useRecord(store);
  const combined = useMemo(
    () => (isLive ? mergeDrillSignals(records, value, coordinator, owner) : records),
    [isLive, records, value, coordinator, owner]
  );

  const legacyPendingStore = useMemo(
    () =>
      ops.pendingSos<{ session: string; report: GeometryRecord }>(version, owner, (text) => {
        const data = JSON.parse(text);
        const [report] = restoreGeometryRecords([data.report]);
        if (
          typeof data.session !== 'string' ||
          submissionOf(report)?.authorId !== owner ||
          observationOf(report)?.kind !== 'help'
        ) {
          throw new Error('Invalid SOS');
        }
        return { session: data.session, report };
      }),
    [ops, version, owner]
  );
  const { error: legacyQueueError } = useRecord(legacyPendingStore);

  const outboxRef = useRef<ReturnType<typeof createLocalOutbox> | null>(null);
  const inflightFlushRef = useRef<Promise<OutboxFlushSummary> | null>(null);
  const getOutbox = useCallback(() => {
    if (!outboxRef.current) outboxRef.current = createLocalOutbox();
    return outboxRef.current;
  }, []);
  const runApiFlush = useCallback(
    async (activeSessionId: string): Promise<OutboxFlushSummary> => {
      if (!fieldReports || !owner || !version || !activeSessionId) {
        return { synced: [], deferred: [], failed: [] };
      }
      if (!inflightFlushRef.current) {
        const promise = fieldReports.flushOutbox(version, owner, activeSessionId).finally(() => {
          if (inflightFlushRef.current === promise) inflightFlushRef.current = null;
        });
        inflightFlushRef.current = promise;
      }
      return inflightFlushRef.current;
    },
    [fieldReports, owner, version]
  );
  const [pendingItems, setPendingItems] = useState<ReportOutboxItem[]>([]);
  const [outboxError, setOutboxError] = useState(false);

  const refreshOutbox = useCallback(async () => {
    if (!isLive || !owner || !version) {
      setPendingItems([]);
      return;
    }
    try {
      const items =
        isApi && fieldReports ? await fieldReports.listOutbox(version, owner) : await getOutbox().list(version, owner);
      setPendingItems(items);
      setOutboxError(false);
    } catch {
      setOutboxError(true);
    }
  }, [isLive, isApi, fieldReports, owner, version, getOutbox]);

  useEffect(() => {
    if (!isLive || !owner || !version) {
      setPendingItems([]);
      return;
    }
    let active = true;
    const init = isDrill ? migrateLegacyPendingSos({ incidentVersion: version, ownerId: owner }) : Promise.resolve(0);
    void init
      .then(() => (active ? refreshOutbox() : undefined))
      .catch(() => {
        if (active) setOutboxError(true);
      });
    const unsubscribe = getOutbox().subscribe(() => {
      if (active) void refreshOutbox();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [isLive, isDrill, owner, version, refreshOutbox, getOutbox]);

  const staleItems = useMemo(
    () => (session ? pendingItems.filter((item) => item.sessionId !== session) : []),
    [pendingItems, session]
  );
  const activePending = useMemo(
    () => (session ? pendingItems.filter((item) => item.sessionId === session) : pendingItems),
    [pendingItems, session]
  );

  const queue = useCallback(
    async (report: GeometryRecord): Promise<QueuedMutationResult> => {
      if (!session || !owner) return 'refused';
      const mediaIds = isApi ? extractMediaIds(report) : [];
      const payload = {
        id: report.id,
        idempotencyKey: `report:${report.id}`,
        incidentVersion: version,
        ownerId: owner,
        sessionId: session,
        createdAt: new Date().toISOString(),
        record: report,
        ...(mediaIds.length ? { mediaIds } : {})
      };
      const result =
        isApi && fieldReports ? await fieldReports.enqueueReport(payload) : await getOutbox().enqueue(payload);
      await refreshOutbox();
      return result;
    },
    [isApi, fieldReports, session, owner, version, refreshOutbox, getOutbox]
  );

  const send = useCallback(
    async (record: GeometryRecord, expectedSessionId?: string) => {
      if (!isLive) return 'refused' as const;
      if (expectedSessionId && connection.sessionId() !== expectedSessionId) return 'refused' as const;
      if (isApi && fieldReports) {
        const queued = await queue(record);
        if (queued === 'refused') return 'refused' as const;
        if (queued !== 'queued' && queued !== 'saved') return 'failed' as const;
        const liveSession = connection.sessionId();
        if (!online || !owner || !liveSession) return 'queued' as const;
        let summary = await runApiFlush(liveSession);
        if (summary.synced.includes(record.id)) {
          await refreshOutbox();
          return 'saved' as const;
        }
        if (summary.rejected?.includes(record.id)) {
          await refreshOutbox();
          return 'refused' as const;
        }
        const pendingAfterFirst = await fieldReports.listOutbox(version, owner).catch(() => null);
        if (pendingAfterFirst && !pendingAfterFirst.some((item) => item.id === record.id)) {
          await refreshOutbox();
          return 'saved' as const;
        }
        if (
          !summary.failed.includes(record.id) &&
          pendingAfterFirst?.some((item) => item.id === record.id && item.sessionId === liveSession)
        ) {
          summary = await runApiFlush(liveSession);
          await refreshOutbox();
          if (summary.synced.includes(record.id)) return 'saved' as const;
          if (summary.rejected?.includes(record.id)) return 'refused' as const;
          const pendingAfterSecond = await fieldReports.listOutbox(version, owner).catch(() => null);
          if (pendingAfterSecond && !pendingAfterSecond.some((item) => item.id === record.id)) {
            return 'saved' as const;
          }
          return 'queued' as const;
        }
        await refreshOutbox();
        // Record is safely persisted in the local IndexedDB outbox awaiting retry.
        return 'queued' as const;
      }
      if (!isDrill) return 'refused' as const;
      const brief = stripMediaForDrill(record);
      if (!brief) return 'refused' as const;
      return store.update(
        (current) => (current.some((r) => r.id === record.id) ? current : [...current, brief].slice(-200)),
        expectedSessionId ? { expectedSessionId } : undefined
      );
    },
    [isLive, isApi, isDrill, fieldReports, online, owner, version, connection, store, queue, runApiFlush, refreshOutbox]
  );

  const discardStale = useCallback(async () => {
    const targets = new Set(selectStaleDiscardIds(pendingItems, session));
    for (const item of pendingItems) {
      if (!targets.has(item.id) || item.ownerId !== owner || item.incidentVersion !== version) continue;
      const result = await getOutbox().discardStale(item, () => (connection.sessionId() === session ? session : ''));
      if (result === 'failed') {
        setOutboxError(true);
        return;
      }
    }
    await refreshOutbox();
  }, [pendingItems, session, owner, version, connection, refreshOutbox, getOutbox]);

  const reconcile = useCallback(
    async (id: string) => {
      if (!session) return 'refused' as const;
      const res = await getOutbox().reconcileStale(id, session);
      await refreshOutbox();
      return res;
    },
    [session, refreshOutbox, getOutbox]
  );

  useEffect(() => {
    if (!isLive || !online || !owner || !session || !activePending.length) return;
    let stopped = false;
    let timer: number | undefined;
    let retryAttempt = 0;
    const retry = async () => {
      if (stopped || connection.sessionId() !== session) return;
      const summary =
        isApi && fieldReports
          ? await runApiFlush(session)
          : await getOutbox().flush(
              version,
              owner,
              () => connection.sessionId(),
              {
                async send(payload) {
                  if (stopped || connection.sessionId() !== payload.sessionId) return { status: 'refused' };
                  const status = await send(payload.record, payload.sessionId);
                  return { status: status === 'queued' ? 'failed' : status };
                }
              },
              {
                getActiveOwnerId: () => owner,
                getActiveIncidentVersion: () => version
              }
            );
      if (stopped) return;
      await refreshOutbox();
      const hasRetryableFailure = summary.failed.length > 0 || (summary.mediaRetryPending?.length ?? 0) > 0;
      if (summary.synced.length > 0 && !hasRetryableFailure) {
        retryAttempt = 0;
      }
      const nextDelay = computeOutboxRetryDelayMs(summary, Date.now(), retryAttempt);
      if (hasRetryableFailure && summary.synced.length === 0) {
        retryAttempt = Math.min(retryAttempt + 1, 6);
      }
      if (nextDelay !== null) {
        timer = window.setTimeout(() => void retry(), nextDelay);
      }
    };
    void retry();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [
    isLive,
    isApi,
    fieldReports,
    online,
    owner,
    session,
    activePending.length,
    version,
    send,
    connection,
    runApiFlush,
    refreshOutbox,
    getOutbox
  ]);

  const pending = pendingItems[0] ?? null;
  const previousSession = staleItems.length > 0;
  const queueError = legacyQueueError || outboxError;

  return {
    records: combined,
    send,
    queue,
    pending,
    pendingItems,
    activePendingCount: activePending.length,
    staleItems,
    previousSession,
    queueError,
    discardStale,
    reconcile
  };
}
