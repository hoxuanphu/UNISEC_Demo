import { useSyncExternalStore } from 'react';
import type { RecordStore, Stored } from '../storage/recordStore';

export function useRecord<T>(store: RecordStore<T>): Stored<T> {
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}
