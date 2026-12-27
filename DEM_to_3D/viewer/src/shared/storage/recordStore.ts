/** `error`: the saved record could not be read or written; `value` is what this window works with. */
export type Stored<T> = {
  value: T;
  error: boolean;
  /** The saved record has not been read yet, so `value` says nothing about what is stored. */
  loading?: true;
};

/**
 * Strict acknowledged write outcome (`saved` = persisted/acknowledged by the active adapter,
 * `refused` = rejected by domain/optimistic-lock rule, `failed` = transport/storage error).
 */
export type SaveResult = 'saved' | 'refused' | 'failed';

export type RecordUpdateOptions = {
  expectedSessionId?: string;
};

/** Compatibility contract preserving `snapshot()`, `subscribe()`, `update()` and `clear()`. */
export interface RecordStore<T> {
  /** Same object identity until the record changes. */
  snapshot(): Stored<T>;
  update(change: (latest: T) => T | null, options?: RecordUpdateOptions): Promise<SaveResult>;
  clear(): Promise<SaveResult>;
  subscribe(listener: () => void): () => void;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type MemoryRecordStoreOptions<T> = {
  key: string;
  empty: T;
  decode: (text: string) => T;
  keepUnsaved?: boolean;
  storage: () => StorageLike;
  events?: () => EventTarget;
};

const RECORD_CHANGED_EVENT = 'dear:record-changed';

/**
 * Pure storage-backed RecordStore adapter with stable snapshot references,
 * cross-tab/in-window synchronization, and safe handling of unreadable records.
 * Contains no URL inspection or mode switching.
 */
export function createMemoryRecordStore<T>({
  key,
  empty,
  decode,
  keepUnsaved = false,
  storage,
  events
}: MemoryRecordStoreOptions<T>): RecordStore<T> {
  const absent: Stored<T> = { value: empty, error: false };
  const unreadable: Stored<T> = { value: empty, error: true };
  const listeners = new Set<() => void>();
  let text: string | null = null;
  let saved = absent;
  let unsaved: Stored<T> | null = null;

  const read = (): Stored<T> => {
    let next: string | null;
    try {
      next = storage().getItem(key);
    } catch {
      return unreadable;
    }
    if (next !== text) {
      text = next;
      try {
        saved = next === null ? absent : { value: decode(next), error: false };
      } catch {
        saved = unreadable;
      }
    }
    return saved;
  };

  const keep = (value: T) => {
    if (!keepUnsaved) return;
    unsaved = { value, error: true };
    listeners.forEach((listener) => listener());
  };

  const announce = () => {
    if (events) {
      events().dispatchEvent(new CustomEvent(RECORD_CHANGED_EVENT, { detail: key }));
    } else {
      listeners.forEach((listener) => listener());
    }
  };

  const received = (event: Event) => {
    const source =
      event.type === RECORD_CHANGED_EVENT ? (event as CustomEvent<string>).detail : (event as StorageEvent).key;
    if (source === key || source === null) listeners.forEach((listener) => listener());
  };

  return {
    snapshot: () => unsaved ?? read(),
    async update(change) {
      const stored = read();
      const latest = unsaved ?? stored;
      const next = change(latest.value);
      if (next === null) return 'refused';
      if (next === latest.value) return latest.error ? 'failed' : 'saved';
      if (!stored.error) {
        try {
          storage().setItem(key, JSON.stringify(next));
          unsaved = null;
          announce();
          return 'saved';
        } catch {
          /* Reported below. */
        }
      }
      keep(next);
      return 'failed';
    },
    async clear() {
      const current = unsaved ?? read();
      try {
        storage().removeItem(key);
        unsaved = null;
        announce();
        return 'saved';
      } catch {
        keep(current.value);
        return 'failed';
      }
    },
    subscribe(listener) {
      if (!listeners.size && events) {
        events().addEventListener('storage', received);
        events().addEventListener(RECORD_CHANGED_EVENT, received);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && events) {
          events().removeEventListener('storage', received);
          events().removeEventListener(RECORD_CHANGED_EVENT, received);
        }
      };
    }
  };
}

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
