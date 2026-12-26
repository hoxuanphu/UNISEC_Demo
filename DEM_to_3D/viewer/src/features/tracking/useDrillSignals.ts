import { useMemo, useCallback, useEffect, useSyncExternalStore } from 'react';
import { drillEnabled, drillSession, drillStatus, subscribeDrill } from '../../shared/storage/drillStore';
import { browserRecordStore } from '../../shared/storage/recordStore';
import { storageKeys } from '../../shared/storage/storageKeys';
import { useRecord } from '../../shared/hooks/useRecord';
import type { GeometryRecord } from '../../geo/vector/types';
import { restoreGeometryRecords } from '../geodata/geometrySession';
import { observationOf, observationKey } from '../observations/model';
import { submissionOf } from '../access/submissions';

export function useDrillSignals(version: string, records: GeometryRecord[], coordinator = false, owner = '') {
  const store = useMemo(
    () =>
      browserRecordStore<GeometryRecord[]>({
        key: storageKeys.signals(version),
        empty: [],
        decode: (text) =>
          restoreGeometryRecords(JSON.parse(text)).filter((r) => !!submissionOf(r) && !!observationOf(r))
      }),
    [version]
  );
  const { value } = useRecord(store);
  const combined = useMemo(() => {
    if (!drillEnabled) return records;
    const known = new Set(records.map((r) => r.id));
    const incoming = value.filter(
      (r) =>
        !known.has(r.id) &&
        (coordinator ||
          submissionOf(r)?.authorId === owner ||
          ['water', 'suspected-landslide', 'road-damage'].includes(observationOf(r)!.kind))
    );
    return [...records, ...incoming];
  }, [records, value, coordinator, owner]);
  const send = useCallback(
    async (record: GeometryRecord) => {
      const observation = observationOf(record);
      if (!drillEnabled || !observation) return 'refused';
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
    [store]
  );
  const session = useSyncExternalStore(subscribeDrill, drillSession);
  const online = useSyncExternalStore(subscribeDrill, drillStatus) === 'online';
  const outbox = useMemo(
    () =>
      browserRecordStore<{ session: string; report: GeometryRecord } | null>({
        key: storageKeys.pendingSOS(version, owner),
        empty: null,
        decode(text) {
          const data = JSON.parse(text);
          const [report] = restoreGeometryRecords([data.report]);
          if (
            typeof data.session !== 'string' ||
            submissionOf(report)?.authorId !== owner ||
            observationOf(report)?.kind !== 'help'
          )
            throw new Error('Invalid SOS');
          return { session: data.session, report };
        }
      }),
    [version, owner]
  );
  const { value: pending, error: queueError } = useRecord(outbox);
  const previousSession = !!pending && !!session && pending.session !== session;
  const queue = (report: GeometryRecord) =>
    outbox.update((current) => (session && owner && !current ? { session, report } : null));
  useEffect(() => {
    if (!drillEnabled || !online || previousSession || !owner || !pending) return;
    let stopped = false;
    let timer: number;
    const retry = async () => {
      if (stopped || drillSession() !== pending.session) return;
      const saved = await send(pending.report);
      if (stopped) return;
      if (saved === 'saved') {
        if (outbox.snapshot().value?.report.id === pending.report.id) await outbox.clear();
      } else timer = window.setTimeout(retry, 3000);
    };
    void retry();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [online, previousSession, owner, pending, send, outbox, session]);
  return { records: combined, send, queue, pending, previousSession, queueError, discard: outbox.clear };
}
