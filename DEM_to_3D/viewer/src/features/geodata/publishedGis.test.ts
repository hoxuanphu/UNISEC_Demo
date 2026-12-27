import { describe, it, expect, vi } from 'vitest';
import {
  readPublishedGis,
  publishGisDraft,
  publishedGisKey,
  writePublishedRecords,
  writePublishedEdits
} from './publishedGis';
import {
  createMemoryDearDatabase,
  DEAR_STORES,
  getDefaultDearDatabase,
  openDearDatabase,
  type DearLocalDatabase
} from '../../repositories/local/database';
import {
  exportGisReconciliation,
  migrateLegacyGis,
  publishGisDraftAsync,
  readPublishedGisAsync,
  rollbackGisToLegacy
} from '../../repositories/migration/migrateLegacy';
function store() {
  const entries = new Map<string, string>();
  return {
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => {
      entries.set(k, v);
    },
    removeItem: (k: string) => {
      entries.delete(k);
    },
    key: (i: number) => [...entries.keys()][i] ?? null,
    get length() {
      return entries.size;
    },
    clear: () => entries.clear()
  };
}
describe('GIS publication', () => {
  it('migrates legacy data after one successful publication', () => {
    const s = store();
    s.setItem('dear.geodata.v1', '[]');
    s.setItem('dear.scenario-edits.v1:demo', '[]');
    publishGisDraft('demo', [], [], [], [], s);
    expect(readPublishedGis(s).scenarios.demo).toEqual([]);
    expect(s.getItem(publishedGisKey)).not.toBeNull();
    expect(s.getItem('dear.geodata.v1')).toBeNull();
  });
  it('keeps both datasets when the commit fails', () => {
    const s = store();
    s.setItem('dear.geodata.v1', '[]');
    s.setItem('dear.scenario-edits.v1:demo', '[]');
    s.setItem = () => {
      throw new Error('Quota');
    };
    expect(() => publishGisDraft('demo', [], [], [], [], s)).toThrow('Quota');
    expect(s.getItem(publishedGisKey)).toBeNull();
    expect(s.getItem('dear.geodata.v1')).toBe('[]');
    expect(s.getItem('dear.scenario-edits.v1:demo')).toBe('[]');
  });
  it('refuses to overwrite newer or unrecognized data', () => {
    const s = store();
    s.setItem(
      publishedGisKey,
      JSON.stringify({
        schema: 'dear-gis/v2',
        records: [],
        scenarios: { demo: [{ id: 'newer' }] }
      })
    );
    expect(() => publishGisDraft('demo', [], [], [], [], s)).toThrow('GIS_CONFLICT');
    expect(readPublishedGis(s).scenarios.demo).toHaveLength(1);
    s.setItem(publishedGisKey, '{"schema":"unknown"}');
    expect(() => readPublishedGis(s)).toThrow();
  });
});

it('publishes a second edit after restoration reorders feature JSON fields', () => {
  const s = store();
  const record = {
    id: 'point',
    name: 'Original',
    role: 'reference' as const,
    visible: true,
    source: { name: 'test', format: 'coordinate' as const, importedAt: '2026-10-15T00:00:00Z' },
    feature: {
      type: 'Feature' as const,
      properties: { z: 1, a: 2 },
      geometry: { type: 'Point' as const, coordinates: [104, 21] }
    }
  };
  publishGisDraft('demo', [], [], [record], [], s);
  const renamed = { ...record, name: 'Renamed' };
  expect(() => publishGisDraft('demo', [record], [], [renamed], [], s)).not.toThrow();
  expect(readPublishedGis(s).records[0].name).toBe('Renamed');
  // Real coordinate changes in another tab must still be rejected.
  const moved = {
    ...renamed,
    feature: { ...renamed.feature, geometry: { type: 'Point' as const, coordinates: [105, 21] } }
  };
  publishGisDraft('demo', [renamed], [], [moved], [], s);
  expect(() => publishGisDraft('demo', [renamed], [], [record], [], s)).toThrow('GIS_CONFLICT');
});

it.each(['survey:point-42', 42])('preserves imported GeoJSON feature ID %s between consecutive edits', (id) => {
  const s = store();
  const record = {
    id: 'workspace-point',
    name: 'Survey point',
    role: 'reference' as const,
    visible: true,
    source: { name: 'survey.geojson', format: 'GeoJSON' as const, importedAt: '2026-10-20T00:00:00Z' },
    feature: {
      type: 'Feature' as const,
      id,
      properties: { source: 'survey' },
      geometry: { type: 'Point' as const, coordinates: [104, 21] }
    }
  };
  publishGisDraft('demo', [], [], [record], [], s);
  expect(readPublishedGis(s).records[0].feature.id).toBe(id);
  const renamed = { ...record, name: 'Reviewed survey point' };
  expect(() => publishGisDraft('demo', [record], [], [renamed], [], s)).not.toThrow();
  expect(readPublishedGis(s).records[0]).toEqual(renamed);
});

describe('IndexedDB GIS migration and atomic publication', () => {
  const sampleRecord = (id: string, name: string, extraProps: Record<string, unknown> = {}) => ({
    id,
    name,
    role: 'reference' as const,
    visible: true,
    source: { name: 'survey.geojson', format: 'GeoJSON' as const, importedAt: '2026-10-20T00:00:00Z' },
    feature: {
      type: 'Feature' as const,
      properties: { name, ...extraProps },
      geometry: { type: 'Point' as const, coordinates: [104.04, 21.71] }
    }
  });

  it('migrates legacy dear.gis.v2 in resumable batches, survives interruption and stays idempotent on rerun', async () => {
    const legacy = store();
    const records = [
      sampleRecord('rec-1', 'Point 1'),
      sampleRecord('rec-2', 'Route 1', {
        dearSavedRoute: {
          version: 1,
          mode: 'foot',
          avoidBlocked: true,
          lengthM: 200,
          stops: [
            { latitude: 21.71, longitude: 104.04 },
            { latitude: 21.72, longitude: 104.05 }
          ]
        }
      }),
      sampleRecord('rec-3', 'Report 1', {
        dearSubmission: { id: 'sub-1', authorId: 'res-1', authorName: 'A', submittedAt: '2026-10-20T00:00:00Z' }
      })
    ];
    legacy.setItem(
      publishedGisKey,
      JSON.stringify({
        schema: 'dear-gis/v2',
        records,
        scenarios: { demo: [{ id: 'e1', at: '2026-10-20T00:00:00Z' }] },
        installedSources: ['a'.repeat(64)]
      })
    );

    const db: DearLocalDatabase = createMemoryDearDatabase();
    // Interrupt after first batch
    await expect(
      migrateLegacyGis({
        db,
        storage: legacy,
        batchSize: 1,
        onBatchWritten: (batchIndex) => {
          if (batchIndex === 0) throw new Error('Simulated tab close');
        }
      })
    ).rejects.toThrow('Simulated tab close');
    // Legacy remains active & untouched while interrupted
    expect(legacy.getItem(publishedGisKey)).not.toBeNull();

    // Resume to completion
    const first = await migrateLegacyGis({ db, storage: legacy, batchSize: 1 });
    expect(first.status).toBe('migrated');
    expect(first.recordCount).toBe(3);
    // Source is never auto-deleted
    expect(legacy.getItem(publishedGisKey)).not.toBeNull();

    // Second run is a clean idempotent no-op with zero duplication
    const second = await migrateLegacyGis({ db, storage: legacy, batchSize: 1 });
    expect(second.status).toBe('already-migrated');
    const loaded = await readPublishedGisAsync({ db, storage: legacy });
    expect(loaded.records.map((r) => r.id)).toEqual(['rec-1', 'rec-2', 'rec-3']);
    expect(loaded.installedSources).toEqual(['a'.repeat(64)]);
    expect(loaded.scenarios.demo).toHaveLength(1);
  });

  it('keeps legacy store active on quota failure without corrupting source data', async () => {
    const legacy = store();
    legacy.setItem(
      publishedGisKey,
      JSON.stringify({ schema: 'dear-gis/v2', records: [sampleRecord('r1', 'P1')], scenarios: {} })
    );
    const db = createMemoryDearDatabase({ failOnWrite: new Error('QuotaExceededError') });
    await expect(migrateLegacyGis({ db, storage: legacy })).rejects.toThrow('QuotaExceededError');
    expect(readPublishedGis(legacy).records.map((r) => r.id)).toEqual(['r1']);
  });

  it('detects legacy source changes during migration and requires reconciliation before rollback after new writes', async () => {
    const legacy = store();
    const r1 = sampleRecord('r1', 'Initial');
    legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [r1], scenarios: {} }));
    const db = createMemoryDearDatabase();

    // Simulate another tab writing to localStorage mid-migration before cutover
    const conflicted = await migrateLegacyGis({
      db,
      storage: legacy,
      batchSize: 1,
      onBatchWritten: () => {
        legacy.setItem(
          publishedGisKey,
          JSON.stringify({ schema: 'dear-gis/v2', records: [r1, sampleRecord('r-other', 'Other tab')], scenarios: {} })
        );
      }
    });
    expect(conflicted.status).toBe('source-changed');

    // Clean migration on fresh db
    const db2 = createMemoryDearDatabase();
    const migrated = await migrateLegacyGis({ db: db2, storage: legacy });
    expect(migrated.status).toBe('migrated');

    // Write a new record via atomic async publish
    const rNew = sampleRecord('r-new', 'Added in IDB');
    const before = await readPublishedGisAsync({ db: db2, storage: legacy });
    await publishGisDraftAsync({
      db: db2,
      storage: legacy,
      datasetVersion: 'demo',
      baseRecords: before.records,
      baseEdits: [],
      records: [...before.records, rNew],
      edits: [],
      mirrorLegacy: false
    });

    // Rollback refuses without reconciliation export, then succeeds with exported delta
    await expect(rollbackGisToLegacy({ db: db2, storage: legacy, reconciled: false })).rejects.toThrow(/reconcil/i);
    const delta = await exportGisReconciliation({ db: db2, storage: legacy });
    expect(delta.addedRecordIds).toEqual(['r-new']);
    await rollbackGisToLegacy({ db: db2, storage: legacy, reconciled: true });
    expect((await readPublishedGisAsync({ db: db2, storage: legacy })).records.map((r) => r.id)).toEqual([
      'r1',
      'r-other'
    ]);
  });

  it('reconciles out-of-band legacy localStorage writes on reload instead of dropping them', async () => {
    const legacy = store();
    const r1 = sampleRecord('r1', 'Initial');
    legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [r1], scenarios: {} }));
    const db = createMemoryDearDatabase();
    expect((await migrateLegacyGis({ db, storage: legacy })).status).toBe('migrated');

    const rExternal = sampleRecord('ext-1', 'Written by legacy tab');
    legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [rExternal, r1], scenarios: {} }));
    const reconciled = await migrateLegacyGis({ db, storage: legacy });
    expect(reconciled.status).toBe('migrated');
    expect((await readPublishedGisAsync({ db, storage: legacy })).records.map((r) => r.id)).toEqual(['ext-1', 'r1']);
  });

  it('keeps IndexedDB authoritative and avoids GIS_CONFLICT lockout or data loss when localStorage mirror hits quota', async () => {
    const legacy = store();
    const r1 = sampleRecord('r1', 'Initial');
    legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [r1], scenarios: {} }));
    const db = createMemoryDearDatabase();
    expect((await migrateLegacyGis({ db, storage: legacy })).status).toBe('migrated');

    // Simulate localStorage hitting its 5 MB quota on subsequent writes.
    legacy.setItem = () => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    };

    const r2 = sampleRecord('r2', 'Post-quota record 1');
    const first = await publishGisDraftAsync({
      db,
      storage: legacy,
      datasetVersion: 'demo',
      baseRecords: [r1],
      baseEdits: [],
      records: [r1, r2],
      edits: [],
      mirrorLegacy: true
    });
    expect(first.records.map((r) => r.id)).toEqual(['r1', 'r2']);

    // Next publish against IDB base must succeed (no false GIS_CONFLICT against stale localStorage).
    const r3 = sampleRecord('r3', 'Post-quota record 2');
    const second = await publishGisDraftAsync({
      db,
      storage: legacy,
      datasetVersion: 'demo',
      baseRecords: [r1, r2],
      baseEdits: [],
      records: [r1, r2, r3],
      edits: [],
      mirrorLegacy: true
    });
    expect(second.records.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);

    // Reload migration must NOT overwrite IDB with stale localStorage [r1].
    const reloaded = await migrateLegacyGis({ db, storage: legacy });
    expect(reloaded.status).toBe('already-migrated');
    expect((await readPublishedGisAsync({ db, storage: legacy })).records.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
  });

  it('clears orphan IDB records when retrying an interrupted migration after legacy deletions', async () => {
    const legacy = store();
    const r1 = sampleRecord('r1', 'Kept');
    const r2 = sampleRecord('r2', 'Deleted before retry');
    legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [r1, r2], scenarios: {} }));
    const db = createMemoryDearDatabase();

    // Interrupt migration after writing r1 and r2 by mutating legacy to delete r2.
    let mutated = false;
    const first = await migrateLegacyGis({
      db,
      storage: legacy,
      batchSize: 2,
      onBatchWritten: () => {
        if (!mutated) {
          mutated = true;
          legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [r1], scenarios: {} }));
        }
      }
    });
    expect(first.status).toBe('source-changed');

    // Retrying migration must NOT resurrect deleted orphan r2.
    const retried = await migrateLegacyGis({ db, storage: legacy });
    expect(retried.status).toBe('migrated');
    expect((await readPublishedGisAsync({ db, storage: legacy })).records.map((r) => r.id)).toEqual(['r1']);
  });

  it('reopens a self-healed v2 IndexedDB without VersionError and closes on versionchange', async () => {
    let dbVersion = 1;
    const stores = new Set<string>();
    const openedDbs: Array<{ closed: boolean; onversionchange: ((ev: Event) => void) | null }> = [];

    const fakeFactory = {
      open(_name: string, requestedVersion?: number) {
        const req: Record<string, unknown> = {
          result: null,
          error: null,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
          onblocked: null
        };
        queueMicrotask(() => {
          if (requestedVersion !== undefined && requestedVersion < dbVersion) {
            req.error = new DOMException('VersionError', 'VersionError');
            (req.onerror as (() => void) | null)?.();
            return;
          }
          const needsUpgrade = requestedVersion !== undefined && requestedVersion > dbVersion;
          if (needsUpgrade) dbVersion = requestedVersion!;
          const fakeDb = {
            version: dbVersion,
            closed: false,
            onversionchange: null as ((ev: Event) => void) | null,
            objectStoreNames: {
              contains: (s: string) => stores.has(s)
            },
            createObjectStore: (s: string) => {
              stores.add(s);
              return { createIndex: () => {} };
            },
            close() {
              this.closed = true;
            },
            transaction: () => {
              const tx: Record<string, unknown> = {
                oncomplete: null,
                onerror: null,
                onabort: null,
                abort: () => {},
                objectStore: () => ({
                  get: () => {
                    const r: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      (r.onsuccess as (() => void) | null)?.();
                      (tx.oncomplete as (() => void) | null)?.();
                    });
                    return r;
                  }
                })
              };
              return tx;
            }
          };
          openedDbs.push(fakeDb);
          req.result = fakeDb;
          if (needsUpgrade) (req.onupgradeneeded as (() => void) | null)?.();
          (req.onsuccess as (() => void) | null)?.();
        });
        return req;
      }
    } as unknown as IDBFactory;

    // First open sees empty v1 DB, upgrades to v2 creating all stores.
    const dbA = openDearDatabase({ indexedDB: fakeFactory, name: 'test-db' });
    await dbA.transaction(['gisMeta'], 'readonly', (tx) => tx.store('gisMeta').get('gis'));
    expect(dbVersion).toBe(2);
    expect(DEAR_STORES.every((s) => stores.has(s))).toBe(true);

    // Second open (new page load) must open existing v2 DB without throwing VersionError.
    const dbB = openDearDatabase({ indexedDB: fakeFactory, name: 'test-db' });
    await expect(
      dbB.transaction(['gisMeta'], 'readonly', (tx) => tx.store('gisMeta').get('gis'))
    ).resolves.toBeUndefined();

    // Firing versionchange closes the open handle so another tab's upgrade is never blocked.
    const activeHandle = openedDbs.at(-1)!;
    expect(typeof activeHandle.onversionchange).toBe('function');
    activeHandle.onversionchange?.(new Event('versionchange'));
    expect(activeHandle.closed).toBe(true);
    dbA.close();
    dbB.close();
  });

  it('FE-F01: a stale tab must not replace committed GIS records or edit logs on reload', async () => {
    const storage = store(),
      db = createMemoryDearDatabase();
    const initial = sampleRecord('initial', 'Initial');
    const legacy = { schema: 'dear-gis/v2', records: [initial], scenarios: {} };
    storage.setItem(publishedGisKey, JSON.stringify(legacy));
    await migrateLegacyGis({ db, storage });
    const set = storage.setItem;
    storage.setItem = () => {
      throw new Error('quota');
    };
    const saved = await publishGisDraftAsync({
      db,
      storage,
      datasetVersion: 'demo',
      baseRecords: [initial],
      baseEdits: [],
      records: [initial, sampleRecord('A', 'A')],
      edits: [{ id: 'edit' } as never]
    });
    storage.setItem = set;
    const current = await publishGisDraftAsync({
      db,
      storage,
      datasetVersion: 'demo',
      baseRecords: saved.records,
      baseEdits: saved.scenarios.demo,
      records: [...saved.records, sampleRecord('B', 'B')],
      edits: saved.scenarios.demo
    });
    storage.setItem(publishedGisKey, JSON.stringify({ ...legacy, records: [initial, sampleRecord('C', 'C')] }));
    await migrateLegacyGis({ db, storage });
    expect(await readPublishedGisAsync({ db, storage })).toEqual(current);
  });

  it('FE-F01: rejects stale drafts without ever exposing them to storage listeners', async () => {
    const storage = store(),
      db = createMemoryDearDatabase();
    await migrateLegacyGis({ db, storage });
    const spy = vi.spyOn(storage, 'setItem');
    await expect(
      publishGisDraftAsync({
        db,
        storage,
        datasetVersion: 'demo',
        baseRecords: [sampleRecord('missing', 'deleted')],
        baseEdits: [],
        records: [sampleRecord('invalid', 'invalid')],
        edits: []
      })
    ).rejects.toThrow('GIS_CONFLICT');
    expect(spy).not.toHaveBeenCalled();
  });

  it('FE-F01: preserves record A published during localStorage quota failure when localStorage recovers and writePublishedRecords or writePublishedEdits runs', async () => {
    const legacy = store();
    const realSetItem = legacy.setItem;
    const initial = sampleRecord('initial', 'Initial');
    const recA = sampleRecord('rec-A', 'Record A');
    const recB = sampleRecord('rec-B', 'Record B');
    legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [initial], scenarios: {} }));
    vi.stubGlobal('localStorage', legacy);
    try {
      const db = getDefaultDearDatabase();
      // Reset default db tables via a fresh migration after clearing any prior test state.
      await db.transaction([...DEAR_STORES], 'readwrite', async (tx) => {
        await Promise.all(DEAR_STORES.map((s) => tx.store(s).clear()));
      });

      expect((await migrateLegacyGis({ db, storage: legacy })).status).toBe('migrated');

      // 1. Simulate localStorage quota exhaustion, then publish record A into IndexedDB.
      legacy.setItem = () => {
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      };
      await publishGisDraftAsync({
        db,
        storage: legacy,
        datasetVersion: 'demo',
        baseRecords: [initial],
        baseEdits: [],
        records: [initial, recA],
        edits: [],
        mirrorLegacy: true
      });
      expect((await readPublishedGisAsync({ db, storage: legacy })).records.map((r) => r.id)).toEqual([
        'initial',
        'rec-A'
      ]);
      // localStorage still only has [initial].
      expect(readPublishedGis(legacy).records.map((r) => r.id)).toEqual(['initial']);

      // 2. Allow localStorage writes again, then add record B via normal writePublishedRecords.
      legacy.setItem = realSetItem;
      writePublishedRecords([initial, recB], [initial]);
      // Flush async IDB commit queue.
      await new Promise((resolve) => setTimeout(resolve, 25));

      const afterRecords = await readPublishedGisAsync({ db, storage: legacy });
      expect(afterRecords.records.map((r) => r.id)).toEqual(['initial', 'rec-A', 'rec-B']);

      // 3. Also verify writePublishedEdits never wipes IDB records when localStorage was stale.
      legacy.setItem(publishedGisKey, JSON.stringify({ schema: 'dear-gis/v2', records: [initial], scenarios: {} }));
      writePublishedEdits('demo', [
        {
          id: 'edit-1',
          at: '2026-10-20T01:00:00Z',
          author: { id: 'm1', name: 'Coordinator' },
          target: { type: 'road', id: 'R1' },
          change: { kind: 'status', from: 'open', to: 'blocked' },
          note: 'Blocked'
        } as never
      ]);
      await new Promise((resolve) => setTimeout(resolve, 25));

      const afterEdits = await readPublishedGisAsync({ db, storage: legacy });
      expect(afterEdits.records.map((r) => r.id)).toEqual(['initial', 'rec-A', 'rec-B']);
      expect(afterEdits.scenarios.demo?.map((e) => e.id)).toEqual(['edit-1']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
