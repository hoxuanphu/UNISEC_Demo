import type { RecordStore, SaveResult, StorageLike, Stored } from '../contracts';
import type { DearLocalDatabase, DearTransaction } from './database';

type LocalOpsRow = {
  key: string;
  value: string | null;
  updatedAt: string;
};

const LOCAL_OPS_SYNC_CHANNEL = 'dear:local-ops-sync';
const LOCAL_OPS_EVENT = 'dear:local-ops-changed';

export type LocalOpsStoreOptions<T> = {
  db: DearLocalDatabase;
  key: string;
  empty: T;
  decode: (text: string) => T;
  keepUnsaved?: boolean;
  storage?: () => StorageLike;
  events?: () => EventTarget;
};

function broadcastLocalOps(key: string, events?: () => EventTarget): void {
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(LOCAL_OPS_SYNC_CHANNEL);
      ch.postMessage({ key });
      ch.close();
    } catch {
      /* Ignore restricted BroadcastChannel environments. */
    }
  }
  if (events) {
    try {
      events().dispatchEvent(new CustomEvent(LOCAL_OPS_EVENT, { detail: key }));
    } catch {
      /* Ignore restricted EventTarget environments. */
    }
  }
}

/**
 * IndexedDB-backed RecordStore using the `localOps` object store as the authoritative persistence layer.
 * Preserves synchronous `snapshot()` identity for `useSyncExternalStore`, lazily migrates legacy
 * `localStorage` entries without deleting the legacy source, and mirrors best-effort to `localStorage`.
 */
export function createLocalOpsStore<T>({
  db,
  key,
  empty,
  decode,
  keepUnsaved = false,
  storage,
  events
}: LocalOpsStoreOptions<T>): RecordStore<T> {
  const absent: Stored<T> = { value: empty, error: false };
  const unreadable: Stored<T> = { value: empty, error: true };
  const listeners = new Set<() => void>();

  let cachedRaw: string | null = null;
  let saved: Stored<T> = { ...absent, loading: true };
  let unsaved: Stored<T> | null = null;
  const notify = () => {
    for (const listener of listeners) listener();
  };

  // Only a missing row may import legacy state. A null value is an explicit
  // tombstone, even if removing the corresponding mirror failed.
  const readCurrent = async (tx: DearTransaction) => {
    const table = tx.store('localOps');
    const row = await table.get<LocalOpsRow>(key);
    const raw = row ? row.value : (storage?.().getItem(key) ?? null);
    const value = raw === null ? empty : decode(raw);
    if (!row && raw !== null) {
      await table.put({ key, value: raw, updatedAt: new Date().toISOString() });
    }
    return { raw, value };
  };

  const apply = (raw: string | null, value: T) => {
    if (!saved.error && !saved.loading && raw === cachedRaw && !unsaved) return;
    cachedRaw = raw;
    saved = raw === null ? absent : { value, error: false };
    unsaved = null;
    notify();
  };

  const hydrate = async () => {
    try {
      const current = await db.transaction(['localOps'], 'readwrite', readCurrent);
      if (unsaved && current.raw === cachedRaw) return;
      apply(current.raw, current.value);
    } catch {
      if (saved !== unreadable) {
        saved = unreadable;
        notify();
      }
    }
  };

  const mirrorBestEffort = (json: string | null) => {
    if (!storage) return;
    try {
      if (json === null) storage().removeItem(key);
      else storage().setItem(key, json);
    } catch {
      /* IndexedDB localOps is authoritative; localStorage quota/denial never fails the commit. */
    }
  };

  let channel: BroadcastChannel | null = null;
  const onEvent = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    if (detail === key) void hydrate();
  };

  return {
    snapshot: () => unsaved ?? saved,

    async update(change) {
      let pending: Stored<T> | undefined;
      try {
        // The predicate must see the last committed row, not the last
        // BroadcastChannel message. IndexedDB serializes competing writers.
        const result = await db.transaction(['localOps'], 'readwrite', async (tx) => {
          const current = await readCurrent(tx);
          const draft = unsaved && cachedRaw === current.raw ? unsaved : null;
          const latest = draft ? draft.value : current.value;
          const next = change(latest);
          if (next === null) return { ...current, status: 'refused' as const, changed: false };
          if (next === latest && !draft) return { ...current, status: 'saved' as const, changed: false };
          pending = { value: next, error: true };
          const raw = JSON.stringify(next);
          await tx.store('localOps').put({ key, value: raw, updatedAt: new Date().toISOString() });
          return { raw, value: next, status: 'saved' as const, changed: true };
        });
        if (result.changed) mirrorBestEffort(result.raw);
        apply(result.raw, result.value);
        if (result.changed) broadcastLocalOps(key, events);
        return result.status;
      } catch {
        if (keepUnsaved && pending) {
          unsaved = pending;
          notify();
        }
        return 'failed';
      }
    },

    async clear(): Promise<SaveResult> {
      try {
        await db.transaction(['localOps'], 'readwrite', (tx) =>
          tx.store('localOps').put({ key, value: null, updatedAt: new Date().toISOString() })
        );
        mirrorBestEffort(null);
        apply(null, empty);
        broadcastLocalOps(key, events);
        return 'saved';
      } catch {
        return 'failed';
      }
    },

    subscribe(listener) {
      if (!listeners.size) {
        if (events) {
          events().addEventListener(LOCAL_OPS_EVENT, onEvent);
        }
        if (typeof BroadcastChannel !== 'undefined') {
          try {
            channel = new BroadcastChannel(LOCAL_OPS_SYNC_CHANNEL);
            channel.addEventListener('message', (ev: MessageEvent) => {
              if ((ev.data as { key?: string } | null)?.key === key) void hydrate();
            });
          } catch {
            channel = null;
          }
        }
      }
      listeners.add(listener);
      void hydrate();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          if (events) events().removeEventListener(LOCAL_OPS_EVENT, onEvent);
          channel?.close();
          channel = null;
        }
      };
    }
  };
}
