import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GeometryRecord } from '../../geo/vector/types';
import type { QueuedMutationResult, ReportOutboxItem } from '../../repositories/contracts';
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
    async (record: GeometryRecord) => {
      if (!isDrill) return 'refused' as const;
      const brief = stripMediaForDrill(record);
      if (!brief) return 'refused' as const;
      return store.update((current) =>
        current.some((r) => r.id === record.id) ? current : [...current, brief].slice(-200)
      );
    },
    [isDrill, store]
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

  const discard = useCallback(
    async (id?: string) => {
      if (id) {
        await getOutbox().discard(id);
      } else {
        const targets = staleItems.length ? staleItems : pendingItems;
        for (const item of targets) await getOutbox().discard(item.id);
        await legacyPendingStore.clear();
      }
      await refreshOutbox();
    },
    [staleItems, pendingItems, legacyPendingStore, refreshOutbox, getOutbox]
  );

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
      const summary = await getOutbox().flush(version, owner, session, {
        async send(payload) {
          const status = await send(payload.record);
          return { status };
        }
      });
      if (stopped) return;
      await refreshOutbox();
      if (summary.failed.length > 0) {
        timer = window.setTimeout(() => void retry(), 3000);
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
    discard,
    reconcile
  };
}
