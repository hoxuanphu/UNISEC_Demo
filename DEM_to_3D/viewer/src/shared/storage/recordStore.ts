import {
  createMemoryRecordStore,
  type RecordStore,
  type SaveResult,
  type StorageLike,
  type Stored
} from '../../repositories/contracts/types';

export type { RecordStore, SaveResult, Stored };

type Options<T> = {
  key: string;
  empty: T;
  /** Throws on content it cannot restore. That content is then never overwritten. */
  decode: (text: string) => T;
  /** Keep a change in this window when it cannot be saved, reported through `error`. */
  keepUnsaved?: boolean;
  storage?: () => StorageLike;
  events?: () => EventTarget;
};

/** Pure browser-local RecordStore adapter without URL inspection or mode switching. */
export function browserRecordStore<T>({
  key,
  empty,
  decode,
  keepUnsaved = false,
  storage = () => localStorage,
  events = () => window
}: Options<T>): RecordStore<T> {
  return createMemoryRecordStore({
    key,
    empty,
    decode,
    keepUnsaved,
    storage,
    events
  });
}
