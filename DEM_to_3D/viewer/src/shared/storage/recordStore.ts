import { drillEnabled, drillRecordStore } from './drillStore';
/** `error`: the saved record could not be read or written; `value` is what this window works with. */
export type Stored<T> = { value: T; error: boolean };

/** `refused`: the rule applied to the latest record declined. `failed`: it could not be kept; try again. */
export type SaveResult = 'saved' | 'refused' | 'failed';

/**
 * One saved record of the incident workspace. Features read and change records only through
 * this interface, so the browser copy can later be replaced by an API without touching them.
 */
export interface RecordStore<T> {
  /** Same object until the record changes. */
  snapshot(): Stored<T>;
  /** `change` receives the latest record, including changes from other windows. It returns the
   * next one, the same object to leave it, or null to refuse. It may run again when someone else
   * saved first, so it must not have side effects of its own. */
  update(change: (latest: T) => T | null): Promise<SaveResult>;
  clear(): Promise<SaveResult>;
  /** Called after a change in this window or another one. */
  subscribe(listener: () => void): () => void;
}

type Options<T> = {
  key: string;
  empty: T;
  /** Throws on content it cannot restore. That content is then never overwritten. */
  decode: (text: string) => T;
  /** Keep a change in this window when it cannot be saved, reported through `error`. */
  keepUnsaved?: boolean;
  storage?: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  events?: () => EventTarget;
};

const changed = 'dear:record-changed';

export function browserRecordStore<T>({
  key,
  empty,
  decode,
  keepUnsaved = false,
  storage = () => localStorage,
  events = () => window
}: Options<T>): RecordStore<T> {
  if (
    drillEnabled &&
    /^dear\.(rescue-order|resident-guidance|response-work|scenario-revision|signals)\.v1:.+/.test(key)
  )
    return drillRecordStore(key, empty, decode);
  const absent: Stored<T> = { value: empty, error: false },
    unreadable: Stored<T> = { value: empty, error: true };
  const listeners = new Set<() => void>();
  let text: string | null = null,
    saved = absent,
    unsaved: Stored<T> | null = null;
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
    events().dispatchEvent(new CustomEvent(changed, { detail: key }));
  };
  const received = (event: Event) => {
    const source = event.type === changed ? (event as CustomEvent<string>).detail : (event as StorageEvent).key;
    if (source === key || source === null) listeners.forEach((listener) => listener());
  };
  return {
    snapshot: () => unsaved ?? read(),
    async update(change) {
      const stored = read(),
        latest = unsaved ?? stored,
        next = change(latest.value);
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
      if (!listeners.size) {
        events().addEventListener('storage', received);
        events().addEventListener(changed, received);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          events().removeEventListener('storage', received);
          events().removeEventListener(changed, received);
        }
      };
    }
  };
}
