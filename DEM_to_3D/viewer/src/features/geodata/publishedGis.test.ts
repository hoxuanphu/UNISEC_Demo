import { describe, it, expect } from 'vitest';
import { readPublishedGis, publishGisDraft, publishedGisKey } from './publishedGis';
import { createMemoryDearDatabase, type DearLocalDatabase } from '../../repositories/local/database';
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
});
