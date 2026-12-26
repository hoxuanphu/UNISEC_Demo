import { useMemo } from 'react';
import {
  restoreWork,
  workEntry,
  type ResponseWork,
  type WorkEntry,
  type WorkStatus
} from '../../domain/response/responseWork';
import { useRepositories } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore } from '../../shared/storage/recordStore';
import { storageKeys } from '../../shared/storage/storageKeys';

const none: WorkEntry[] = [];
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
  const store = useMemo(() => ops.work(datasetVersion, decodeWork), [ops, datasetVersion]);
  const { value: entries, error } = useRecord(store);
  const record = (task: ResponseWork, status: WorkStatus, note: string, owner: string) => {
    const entry = workEntry(task, status, note, owner, new Date().toISOString());
    void store.update((current) => [...current, entry].slice(-500));
  };
  return {
    entries,
    error,
    record,
    reset: () => {
      void store.clear();
    }
  };
}
