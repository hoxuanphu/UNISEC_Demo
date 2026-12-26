import type { RecordStore, Stored, SaveResult } from './recordStore';

const query = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
export const drillEnabled = query?.get('drill') === '1' && query.get('offline') !== '1';
type DrillState = {
  session: string;
  revision: number;
  records: Record<string, { version: number; value: string | null }>;
};
let state: DrillState | undefined;
let connection: 'connecting' | 'online' | 'offline' = 'connecting';
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
export const drillStatus = () => connection;
export const drillSession = () => state?.session ?? '';
function publish(status: typeof connection, next?: DrillState) {
  if (next && state && next.session === state.session && next.revision < state.revision) return;
  if (status === connection && (!next || (next.session === state?.session && next.revision === state.revision))) return;
  connection = status;
  if (next) state = next;
  for (const listener of listeners) listener();
}
async function poll() {
  try {
    const res = await fetch('/api/drill', { cache: 'no-store', signal: AbortSignal.timeout(4500) });
    if (!res.ok) throw new Error();
    const next: DrillState = await res.json();
    if (!next.session || !next.records) throw new Error();
    publish('online', next);
  } catch {
    publish('offline');
  } finally {
    timer = listeners.size ? setTimeout(poll, 1000) : undefined;
  }
}
export function subscribeDrill(listener: () => void) {
  if (!drillEnabled) return () => {};
  listeners.add(listener);
  if (timer === undefined) timer = setTimeout(poll, 0);
  return () => {
    listeners.delete(listener);
  };
}

/** No local fallback on conflict or loss of connectivity. A successful write must be acknowledged by the drill server. */
export function drillRecordStore<T>(key: string, empty: T, decode: (text: string) => T): RecordStore<T> {
  let saved: Stored<T> = { value: empty, error: false },
    raw: string | null = null;
  const snapshot = () => {
    const text = state?.records[key]?.value ?? null;
    if (raw !== text) {
      raw = text;
      try {
        saved = { value: text === null ? empty : decode(text), error: false };
      } catch {
        saved = { value: empty, error: true };
      }
    }
    return saved;
  };
  async function write(value: T | null): Promise<SaveResult> {
    if (!state || connection !== 'online') return 'failed';
    const { session, records } = state;
    const version = records[key]?.version ?? 0;
    try {
      const res = await fetch('/api/drill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          session,
          key,
          version,
          revision: state.revision,
          value: value === null ? null : JSON.stringify(value)
        })
      });
      if (!res.ok && res.status !== 409) return 'failed';
      const next: DrillState = await res.json();
      if (next.session !== session || state.session !== session) return 'failed';
      publish('online', next);
      return res.ok ? 'saved' : 'refused';
    } catch {
      publish('offline');
      return 'failed';
    }
  }
  return {
    snapshot,
    subscribe: subscribeDrill,
    clear: () => write(null),
    async update(change) {
      const current = snapshot();
      if (current.error || connection !== 'online') return 'failed';
      const next = change(current.value);
      return next === null ? 'refused' : next === current.value ? 'saved' : write(next);
    }
  };
}
