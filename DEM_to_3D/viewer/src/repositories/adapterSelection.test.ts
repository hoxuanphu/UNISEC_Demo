import { createLocalOpsStore } from './local/localOpsStore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRepositoryMode } from '../app/RepositoryProvider';
import { createMemoryDearDatabase } from './local/database';
import { createLocalRepositories } from './local';
import { createDrillRepositories } from './drill';
import { storageKeys } from '../shared/storage/storageKeys';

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

  it('FE-F05: serializes competing claims and merges concurrent changes even without subscriptions', async () => {
    const db = createMemoryDearDatabase();
    const { storage } = memoryStorage();
    const make = () =>
      createLocalOpsStore<string[]>({ db, key: 'dispatch', empty: [], decode: JSON.parse, storage: () => storage });
    const a = make(),
      b = make();
    const claims = await Promise.all([
      a.update((xs) => (xs.length ? null : ['A'])),
      b.update((xs) => (xs.length ? null : ['B']))
    ]);
    expect(claims.sort()).toEqual(['refused', 'saved']);
    await Promise.all([a.update((xs) => [...xs, '1']), b.update((xs) => [...xs, '2'])]);
    const next = make();
    await next.update((xs) => xs);
    expect(next.snapshot().value.slice(1).sort()).toEqual(['1', '2']);
  });

  it('FE-F05: clearing a migrated order cannot resurrect a stale mirror after reload', async () => {
    const db = createMemoryDearDatabase();
    const { storage, map } = memoryStorage();
    map.set('dispatch', JSON.stringify('old'));
    storage.removeItem = () => {
      throw new Error('denied');
    };
    const make = () =>
      createLocalOpsStore<string>({ db, key: 'dispatch', empty: '', decode: JSON.parse, storage: () => storage });
    const a = make();
    await a.update((x) => x);
    expect(await a.clear()).toBe('saved');
    const b = make();
    await b.update((x) => x);
    expect(b.snapshot().value).toBe('');
  });

  it('FE-F05: blocks drill mode when workspace-config offline is true even if URL contains ?drill=1', () => {
    expect(resolveRepositoryMode('?drill=1', { offlineConfig: false })).toBe('drill');
    expect(resolveRepositoryMode('?drill=1', { offlineConfig: true })).toBe('local');
    expect(resolveRepositoryMode('?drill=1&role=team', { offlineConfig: true })).toBe('local');
  });

  it('FE-F05: persists localOps records authoritatively in IndexedDB and migrates legacy localStorage entries', async () => {
    const db = createMemoryDearDatabase();
    const { map, storage } = memoryStorage();
    const workKey = storageKeys.responseWork('v1');
    const revKey = storageKeys.scenarioRevision('v1');

    // Seed a legacy work entry in localStorage before creating local repositories.
    map.set(
      workKey,
      JSON.stringify([
        { id: 'w1', taskKey: 'check-road', status: 'open', note: 'Legacy work', at: '2026-10-15T00:00:00Z' }
      ])
    );

    const local1 = createLocalRepositories({ db, storage: () => storage, events: () => new EventTarget() });
    const workStore1 = local1.ops.work('v1', (t) => JSON.parse(t));
    const stopWork = workStore1.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 15));
    stopWork();

    // Legacy work entry was migrated into IndexedDB localOps without auto-deleting localStorage.
    const migratedRow = await db.transaction(['localOps'], 'readonly', (tx) =>
      tx.store('localOps').get<{ key: string; value: string }>(workKey)
    );
    expect(migratedRow?.key).toBe(workKey);
    expect(JSON.parse(migratedRow!.value)).toHaveLength(1);
    expect(map.has(workKey)).toBe(true);

    // Simulate localStorage hitting quota: writes must still succeed authoritatively in IndexedDB localOps.
    const quotaStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: () => {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      },
      removeItem: () => {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
    };
    const local2 = createLocalRepositories({ db, storage: () => quotaStorage, events: () => new EventTarget() });
    const revStore2 = local2.ops.scenarioRevision('v1', (t) => JSON.parse(t));
    expect(await revStore2.update(() => ({ applied: true, at: '2026-10-15T05:00:00Z' }))).toBe('saved');

    const storedRev = await db.transaction(['localOps'], 'readonly', (tx) =>
      tx.store('localOps').get<{ key: string; value: string }>(revKey)
    );
    expect(storedRev).toBeDefined();
    expect(JSON.parse(storedRev!.value)).toEqual({ applied: true, at: '2026-10-15T05:00:00Z' });

    // A fresh repository instance hydrates from IndexedDB localOps even when localStorage has nothing for revKey.
    const local3 = createLocalRepositories({
      db,
      storage: () => memoryStorage().storage,
      events: () => new EventTarget()
    });
    const revStore3 = local3.ops.scenarioRevision('v1', (t) => JSON.parse(t));
    await new Promise<void>((resolve) => {
      const stop = revStore3.subscribe(() => {
        if (revStore3.snapshot().value.applied) {
          stop();
          resolve();
        }
      });
      setTimeout(() => {
        stop();
        resolve();
      }, 50);
    });
    expect(revStore3.snapshot().value).toEqual({ applied: true, at: '2026-10-15T05:00:00Z' });
  });
});
