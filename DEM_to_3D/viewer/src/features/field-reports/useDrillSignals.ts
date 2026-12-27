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
 * - Immediate fixed backoff (3 s) if any send failed;
 * - Just after the earliest active lease expires if an item was blocked by a closed/sibling tab's lease;
 * - `null` when no automatic retry is needed.
 */
export function computeOutboxRetryDelayMs(summary: OutboxFlushSummary, nowMs: number = Date.now()): number | null {
  let delay: number | null = summary.failed.length > 0 ? 3000 : null;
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

export function useDrillSignals(version: string, records: GeometryRecord[], coordinator = false, owner = '') {
  const { ops, connection } = useRepositories();
  const { isDrill, online, sessionId: session } = useRepositoryConnection();
  const store = useMemo(() => ops.signals(version, decodeSignals), [ops, version]);
  const { value } = useRecord(store);
  const combined = useMemo(
    () => (isDrill ? mergeDrillSignals(records, value, coordinator, owner) : records),
    [isDrill, records, value, coordinator, owner]
  );

  const send = useCallback(
    async (record: GeometryRecord, expectedSessionId?: string) => {
      if (!isDrill) return 'refused' as const;
      if (expectedSessionId && connection.sessionId() !== expectedSessionId) return 'refused' as const;
      const brief = stripMediaForDrill(record);
      if (!brief) return 'refused' as const;
      return store.update(
        (current) => (current.some((r) => r.id === record.id) ? current : [...current, brief].slice(-200)),
        expectedSessionId ? { expectedSessionId } : undefined
      );
    },
    [isDrill, connection, store]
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
  const getOutbox = useCallback(() => {
    if (!outboxRef.current) outboxRef.current = createLocalOutbox();
    return outboxRef.current;
  }, []);
  const [pendingItems, setPendingItems] = useState<ReportOutboxItem[]>([]);
  const [outboxError, setOutboxError] = useState(false);

  const refreshOutbox = useCallback(async () => {
    if (!isDrill || !owner || !version) {
      setPendingItems([]);
      return;
    }
    try {
      const items = await getOutbox().list(version, owner);
      setPendingItems(items);
      setOutboxError(false);
    } catch {
      setOutboxError(true);
    }
  }, [isDrill, owner, version, getOutbox]);

  useEffect(() => {
    if (!isDrill || !owner || !version) {
      setPendingItems([]);
      return;
    }
    let active = true;
    void migrateLegacyPendingSos({ incidentVersion: version, ownerId: owner })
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
  }, [isDrill, owner, version, refreshOutbox, getOutbox]);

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
      const result = await getOutbox().enqueue({
        id: report.id,
        idempotencyKey: `report:${report.id}`,
        incidentVersion: version,
        ownerId: owner,
        sessionId: session,
        createdAt: new Date().toISOString(),
        record: report
      });
      await refreshOutbox();
      return result;
    },
    [session, owner, version, refreshOutbox, getOutbox]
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
    if (!isDrill || !online || !owner || !session || !activePending.length) return;
    let stopped = false;
    let timer: number | undefined;
    const retry = async () => {
      if (stopped || connection.sessionId() !== session) return;
      const summary = await getOutbox().flush(
        version,
        owner,
        () => connection.sessionId(),
        {
          async send(payload) {
            if (stopped || connection.sessionId() !== payload.sessionId) return { status: 'refused' };
            const status = await send(payload.record, payload.sessionId);
            return { status };
          }
        },
        {
          getActiveOwnerId: () => owner,
          getActiveIncidentVersion: () => version
        }
      );
      if (stopped) return;
      await refreshOutbox();
      const nextDelay = computeOutboxRetryDelayMs(summary, Date.now());
      if (nextDelay !== null) {
        timer = window.setTimeout(() => void retry(), nextDelay);
      }
    };
    void retry();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [isDrill, online, owner, session, activePending.length, version, send, connection, refreshOutbox, getOutbox]);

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
