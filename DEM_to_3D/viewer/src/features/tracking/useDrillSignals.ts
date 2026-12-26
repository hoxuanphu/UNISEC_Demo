import { useCallback, useEffect, useMemo } from 'react';
import type { GeometryRecord } from '../../geo/vector/types';
import { useRepositories, useRepositoryConnection } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { submissionOf } from '../access/submissions';
import { restoreGeometryRecords } from '../geodata/geometrySession';
import { observationKey, observationOf } from '../observations/model';

const decodeSignals = (text: string) =>
  restoreGeometryRecords(JSON.parse(text)).filter((r) => !!submissionOf(r) && !!observationOf(r));

export function useDrillSignals(version: string, records: GeometryRecord[], coordinator = false, owner = '') {
  const { ops, connection } = useRepositories();
  const { isDrill, online, sessionId: session } = useRepositoryConnection();
  const store = useMemo(() => ops.signals(version, decodeSignals), [ops, version]);
  const { value } = useRecord(store);
  const combined = useMemo(() => {
    if (!isDrill) return records;
    const known = new Set(records.map((r) => r.id));
    const incoming = value.filter(
      (r) =>
        !known.has(r.id) &&
        (coordinator ||
          submissionOf(r)?.authorId === owner ||
          ['water', 'suspected-landslide', 'road-damage'].includes(observationOf(r)!.kind))
    );
    return [...records, ...incoming];
  }, [isDrill, records, value, coordinator, owner]);
  const send = useCallback(
    async (record: GeometryRecord) => {
      const observation = observationOf(record);
      if (!isDrill || !observation) return 'refused';
      // Send only the drill report. Local imports, media and saved routes remain on the device.
      const brief = {
        ...record,
        feature: {
          ...record.feature,
          properties: {
            ...record.feature.properties,
            [observationKey]: { ...observation, photos: [], voice: undefined }
          }
        }
      };
      return store.update((current) =>
        current.some((r) => r.id === record.id) ? current : [...current, brief].slice(-200)
      );
    },
    [isDrill, store]
  );
  const outbox = useMemo(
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
  const { value: pending, error: queueError } = useRecord(outbox);
  const previousSession = !!pending && !!session && pending.session !== session;
  const queue = (report: GeometryRecord) =>
    outbox.update((current) => (session && owner && !current ? { session, report } : null));
  useEffect(() => {
    if (!isDrill || !online || previousSession || !owner || !pending) return;
    let stopped = false;
    let timer: number;
    const retry = async () => {
      if (stopped || connection.sessionId() !== pending.session) return;
      const saved = await send(pending.report);
      if (stopped) return;
      if (saved === 'saved') {
        if (outbox.snapshot().value?.report.id === pending.report.id) await outbox.clear();
      } else {
        timer = window.setTimeout(retry, 3000);
      }
    };
    void retry();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [isDrill, online, previousSession, owner, pending, send, outbox, connection]);
  return { records: combined, send, queue, pending, previousSession, queueError, discard: outbox.clear };
}
