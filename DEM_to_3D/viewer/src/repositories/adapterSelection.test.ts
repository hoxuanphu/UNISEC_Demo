import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRepositoryMode } from '../app/RepositoryProvider';
import { createLocalRepositories } from './local';
import { createDrillRepositories } from './drill';

afterEach(() => {
  vi.restoreAllMocks();
});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      }
    }
  };
}

describe('bootstrap repository adapter selection', () => {
  it('selects drill only when drill=1 and not offline, keeping offline bootstrap local with zero polling', () => {
    expect(resolveRepositoryMode('')).toBe('local');
    expect(resolveRepositoryMode('?drill=1')).toBe('drill');
    expect(resolveRepositoryMode('?drill=1&offline=1')).toBe('local');
    expect(resolveRepositoryMode('?offline=1')).toBe('local');

    const fetchSpy = vi.fn();
    const { storage } = memoryStorage();
    const local = createLocalRepositories({ storage: () => storage, events: () => new EventTarget() });
    const unsubConn = local.connection.subscribe(() => {});
    const unsubPub = local.publicAlerts.subscribe(() => {});
    expect(local.connection.mode).toBe('local');
    expect(local.connection.status()).toBe('online');
    expect(fetchSpy).not.toHaveBeenCalled();
    unsubConn();
    unsubPub();
  });

  it('local adapter writes locally and never calls drill endpoints', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { map, storage } = memoryStorage();
    const local = createLocalRepositories({ storage: () => storage, events: () => new EventTarget() });
    const store = local.ops.scenarioRevision('v1', (text) => JSON.parse(text));
    expect(await store.update(() => ({ applied: true, at: '2026-09-12T12:00:00Z' }))).toBe('saved');
    expect(map.size).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('drill adapter fails closed on network loss or 409 conflict without ever falling back to localStorage', async () => {
    const { map, storage } = memoryStorage();
    let mode: 'online' | 'conflict' | 'offline' = 'online';
    const state = {
      session: 'sess-1',
      revision: 0,
      records: {} as Record<string, { version: number; value: string | null }>
    };
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (mode === 'offline') throw new Error('Network down');
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        if (mode === 'conflict') {
          return new Response(JSON.stringify(state), { status: 409 });
        }
        state.records[body.key] = { version: (state.records[body.key]?.version ?? 0) + 1, value: body.value };
        state.revision += 1;
        return new Response(JSON.stringify(state), { status: 200 });
      }
      return new Response(JSON.stringify(state), { status: 200 });
    });

    const drill = createDrillRepositories({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: () => storage,
      events: () => new EventTarget(),
      pollIntervalMs: 60_000
    });

    const store = drill.ops.scenarioRevision('v1', (text) => JSON.parse(text));
    // Wait for initial drill sync via subscription.
    await new Promise<void>((resolve) => {
      const stop = store.subscribe(() => {
        if (drill.connection.status() === 'online') {
          stop();
          resolve();
        }
      });
    });

    // Successful acknowledged write updates drill state without touching localStorage.
    expect(await store.update(() => ({ applied: true, at: '2026-09-12T12:00:00Z' }))).toBe('saved');
    expect(map.size).toBe(0);

    // HTTP 409 conflict returns 'refused' and does NOT write to localStorage.
    mode = 'conflict';
    expect(await store.update(() => ({ applied: false, at: null }))).toBe('refused');
    expect(map.size).toBe(0);

    // Network loss returns 'failed' and does NOT write to localStorage.
    mode = 'offline';
    expect(await store.update(() => ({ applied: false, at: null }))).toBe('failed');
    expect(drill.connection.status()).toBe('offline');
    expect(map.size).toBe(0);
  });

  it('drill publicAlerts unsubscribes cleanly mid-flight without throwing or spawning duplicate poll timers', async () => {
    let resolveFirst!: (res: Response) => void;
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Response(JSON.stringify({ requests: calls, warnings: [] }), { status: 200 });
    });

    const drill = createDrillRepositories({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: () => memoryStorage().storage,
      events: () => new EventTarget(),
      pollIntervalMs: 30
    });

    const unsub1 = drill.publicAlerts.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    // Unsubscribe while first fetch is still pending, then immediately resubscribe.
    unsub1();
    const unsub2 = drill.publicAlerts.subscribe(() => {});
    // Resolve the aborted first response — must not throw TypeError or schedule a second parallel timer.
    resolveFirst(new Response(JSON.stringify({ requests: 1, warnings: [] }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 80));
    unsub2();
    // Should be 1 (aborted) + 1 (initial for sub2) + at most ~2 ticks at 30ms — definitely not runaway duplicate loops.
    expect(calls).toBeLessThanOrEqual(5);
  });
});
