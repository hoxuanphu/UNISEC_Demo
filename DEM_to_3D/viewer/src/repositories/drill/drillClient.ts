import type { ConnectionState, RecordStore, RepositoryConnection, SaveResult, Stored } from '../contracts';

type DrillState = {
  session: string;
  revision: number;
  records: Record<string, { version: number; value: string | null }>;
};

export type DrillClientOptions = {
  endpoint?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
};

export type DrillClient = {
  connection: RepositoryConnection;
  recordStore<T>(key: string, empty: T, decode: (text: string) => T): RecordStore<T>;
};

/**
 * Fail-closed client for the localhost `--drill` RAM server.
 * Polling runs only while subscribed; conflicts (409) and connectivity loss never fall back to localStorage.
 */
export function createDrillClient(options: DrillClientOptions = {}): DrillClient {
  const endpoint = options.endpoint ?? '/api/drill';
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const pollIntervalMs = options.pollIntervalMs ?? 1000;

  let state: DrillState | undefined;
  let status: ConnectionState = 'connecting';
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;

  const publish = (nextStatus: ConnectionState, nextState?: DrillState) => {
    if (nextState && state && nextState.session === state.session && nextState.revision < state.revision) return;
    if (
      nextStatus === status &&
      (!nextState || (nextState.session === state?.session && nextState.revision === state.revision))
    ) {
      return;
    }
    status = nextStatus;
    if (nextState) state = nextState;
    for (const listener of listeners) listener();
  };

  const poll = async () => {
    timer = undefined;
    if (polling || !listeners.size) return;
    polling = true;
    try {
      const res = await fetchImpl(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(4500) });
      if (!res.ok) throw new Error();
      const next: DrillState = await res.json();
      if (!next.session || !next.records) throw new Error();
      publish('online', next);
    } catch {
      publish('offline');
    } finally {
      polling = false;
      if (listeners.size && timer === undefined) {
        timer = setTimeout(poll, pollIntervalMs);
      }
    }
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (!polling && timer === undefined) timer = setTimeout(poll, 0);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  };

  const connection: RepositoryConnection = {
    mode: 'drill',
    status: () => status,
    sessionId: () => state?.session ?? '',
    subscribe
  };

  function recordStore<T>(key: string, empty: T, decode: (text: string) => T): RecordStore<T> {
    let saved: Stored<T> = { value: empty, error: false };
    let raw: string | null = null;

    const snapshot = (): Stored<T> => {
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

    async function write(value: T | null, expectedSessionId?: string): Promise<SaveResult> {
      if (!state || status !== 'online') return 'failed';
      if (expectedSessionId && state.session !== expectedSessionId) return 'refused';
      const { session, records } = state;
      const version = records[key]?.version ?? 0;
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            session: expectedSessionId ?? session,
            key,
            version,
            revision: state.revision,
            value: value === null ? null : JSON.stringify(value)
          })
        });
        if (!res.ok && res.status !== 409) return 'failed';
        const next: DrillState = await res.json();
        if (next.session !== session || state.session !== session) {
          if (next.session && next.records) publish('online', next);
          return expectedSessionId ? 'refused' : 'failed';
        }
        publish('online', next);
        return res.ok ? 'saved' : 'refused';
      } catch {
        publish('offline');
        return 'failed';
      }
    }

    return {
      snapshot,
      subscribe,
      clear: () => write(null),
      async update(change, updateOptions) {
        const current = snapshot();
        if (current.error || status !== 'online') return 'failed';
        if (updateOptions?.expectedSessionId && state?.session !== updateOptions.expectedSessionId) {
          return 'refused';
        }
        const next = change(current.value);
        return next === null
          ? 'refused'
          : next === current.value
            ? 'saved'
            : write(next, updateOptions?.expectedSessionId);
      }
    };
  }

  return { connection, recordStore };
}
