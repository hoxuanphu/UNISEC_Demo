import { useMemo, useState } from 'react';
import {
  latestWorkByTask,
  restoreWork,
  workEntry,
  type ResponseWork,
  type WorkEntry,
  type WorkLatestMap,
  type WorkStatus
} from '../../domain/response/responseWork';
import { useRepositories, useRepositoryConnection } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore, type RecordStore, type SaveResult } from '../../shared/storage/recordStore';
import { storageKeys } from '../../shared/storage/storageKeys';

const none: WorkEntry[] = [];
const emptyLatest: Record<string, WorkEntry> = {};
const emptyLatestSnapshot = { value: emptyLatest, error: false };
const noopLatestStore: RecordStore<Record<string, WorkEntry>> = {
  snapshot: () => emptyLatestSnapshot,
  subscribe: () => () => {},
  update: async () => 'refused',
  clear: async () => 'refused'
};
const decodeWork = (text: string) => {
  if (text.length > 2_000_000) throw new Error('Work history limit');
  return restoreWork(JSON.parse(text));
};

export const responseWorkStore = (datasetVersion: string) =>
  browserRecordStore<WorkEntry[]>({
    key: storageKeys.responseWork(datasetVersion),
    empty: none,
    keepUnsaved: true,
    decode: decodeWork
  });

export function useResponseWork(datasetVersion: string) {
  const { ops } = useRepositories();
  const { isApi } = useRepositoryConnection();
  const store = useMemo(() => ops.work(datasetVersion, decodeWork), [ops, datasetVersion]);
  const latestStore = useMemo(
    () => (ops.workLatest ? ops.workLatest(datasetVersion) : noopLatestStore),
    [ops, datasetVersion]
  );
  const { value: entries, error } = useRecord(store);
  const { value: apiLatest, error: latestError } = useRecord(latestStore);
  const latestByTask: WorkLatestMap = useMemo(
    () => (ops.workLatest ? apiLatest : latestWorkByTask(entries)),
    [ops.workLatest, apiLatest, entries]
  );
  const [saveError, setSaveError] = useState(false);
  const record = async (task: ResponseWork, status: WorkStatus, note: string, owner: string): Promise<SaveResult> => {
    const entry = workEntry(task, status, note, owner, new Date().toISOString());
    // In API mode, never slice off the oldest entry client-side: the backend stores full history
    // and returns the latest 500-event window, while opsRepo.work().update() enforces append-only integrity.
    const result = await store.update((current) => (isApi ? [...current, entry] : [...current, entry].slice(-500)));
    setSaveError(result !== 'saved');
    return result;
  };
  return {
    entries,
    latestByTask,
    error: error || latestError || saveError,
    record,
    reset: () => {
      void store.clear();
    }
  };
}
