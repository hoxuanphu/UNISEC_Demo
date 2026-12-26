import { describe, expect, it } from 'vitest';
import type { GeometryRecord } from '../../geo/vector/types';
import { createMemoryDearDatabase } from '../../repositories/local/database';
import {
  migrateLegacyGis,
  publishGisDraftAsync,
  readPublishedGisAsync
} from '../../repositories/migration/migrateLegacy';
import { mergeRecords } from './publishedGis';

const record = (id: string, name = id): GeometryRecord => ({
  id,
  name,
  role: 'reference',
  visible: true,
  source: { name: 'test', format: 'drawing', importedAt: '2026-10-14T06:00:00Z' },
  feature: { type: 'Feature', geometry: { type: 'Point', coordinates: [104, 21.7] }, properties: { name } }
});

describe('concurrent GIS writes', () => {
  it("keeps a report another tab added while applying this tab's edit and removal", () => {
    const base = [record('a'), record('b')];
    const stored = [...base, record('resident-report')];
    const local = [record('a', 'a reviewed')];
    const out = mergeRecords(stored, base, local);
    expect(out.map((item) => item.id)).toEqual(['a', 'resident-report']);
    expect(out[0].name).toBe('a reviewed');
  });

  it('adds new local records after the stored ones', () => {
    const base = [record('a')];
    expect(
      mergeRecords([record('a'), record('other')], base, [record('a'), record('mine')]).map((item) => item.id)
    ).toEqual(['a', 'other', 'mine']);
  });
});

it('does not overwrite another tab when an unchanged feature only has reordered JSON keys', () => {
  const base = record('a');
  const local = {
    ...base,
    feature: { properties: base.feature.properties, geometry: base.feature.geometry, type: base.feature.type }
  };
  expect(mergeRecords([record('a', 'Reviewed elsewhere')], [base], [local])[0].name).toBe('Reviewed elsewhere');
});

describe('two-tab async GIS publication conflicts', () => {
  it('commits atomically for the first tab and returns GIS_CONFLICT for a stale second tab', async () => {
    const sharedDb = createMemoryDearDatabase();
    const initial = [record('a', 'Original')];
    const entries = new Map<string, string>([
      ['dear.gis.v2', JSON.stringify({ schema: 'dear-gis/v2', records: initial, scenarios: {} })]
    ]);
    const storage: Storage = {
      getItem: (k) => entries.get(k) ?? null,
      setItem: (k, v) => {
        entries.set(k, v);
      },
      removeItem: (k) => {
        entries.delete(k);
      },
      key: (i) => [...entries.keys()][i] ?? null,
      get length() {
        return entries.size;
      },
      clear: () => entries.clear()
    };

    await migrateLegacyGis({ db: sharedDb, storage });
    const tabABase = await readPublishedGisAsync({ db: sharedDb, storage });
    const tabBBase = await readPublishedGisAsync({ db: sharedDb, storage });

    await publishGisDraftAsync({
      db: sharedDb,
      storage,
      datasetVersion: 'demo',
      baseRecords: tabABase.records,
      baseEdits: [],
      records: [record('a', 'Tab A edit')],
      edits: []
    });

    await expect(
      publishGisDraftAsync({
        db: sharedDb,
        storage,
        datasetVersion: 'demo',
        baseRecords: tabBBase.records,
        baseEdits: [],
        records: [record('a', 'Tab B stale edit')],
        edits: []
      })
    ).rejects.toThrow('GIS_CONFLICT');

    expect((await readPublishedGisAsync({ db: sharedDb, storage })).records[0].name).toBe('Tab A edit');
  });
});
