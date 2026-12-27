import { storageKeys } from '../../shared/storage/storageKeys';
import {
  installGisSources,
  migrateLegacyGis,
  publishGisDraftAsync as publishGisDraftToIdb,
  readPublishedGisAsync,
  subscribeGisSync,
  syncPublishedEditsToIdb,
  syncPublishedRecordsToIdb
} from '../../repositories/migration/migrateLegacy';
import { restoreGeometryRecords, validateGeometryStorageBudget } from './geometrySession';
import type { GeometryRecord } from '../../geo/vector/types';
import type { ScenarioEdit } from '../../domain/response/scenarioEdits';
export { readPublishedGisAsync, subscribeGisSync };
export const publishedGisKey = storageKeys.publishedGis;
export async function loadGisSession(source?: PreparedGeometrySource) {
  if (source) return installGisSources((snapshot) => withPreparedRecords(source, snapshot));
  const result = await migrateLegacyGis();
  if (result.status === 'source-changed') throw new Error('GIS_CONFLICT');
  return readPublishedGisAsync();
}
export type GisBootstrap = { records: GeometryRecord[]; failed: boolean };
/** Records a workspace starts from. When the installation cannot be written, records that
 * were already saved stay visible next to the prepared ones instead of being hidden by them. */
export async function loadGisBootstrap(source?: PreparedGeometrySource): Promise<GisBootstrap> {
  try {
    return { records: (await loadGisSession(source)).records, failed: false };
  } catch {
    let saved: PublishedGis = { schema: 'dear-gis/v2', records: [], scenarios: {} };
    try {
      saved = await readPublishedGisAsync();
    } catch {
      /* Unreadable storage leaves only the prepared records. */
    }
    return { records: (source ? withPreparedRecords(source, saved) : saved).records, failed: true };
  }
}
/** JSON object field order is not a data change; feature/edit array order still is. */
export function gisValueKey(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );
}
export type PreparedGeometrySource = {
  id: string;
  records: GeometryRecord[];
  additionalSources?: Array<{ id: string; records: GeometryRecord[] }>;
};
export const preparedSources = (source: PreparedGeometrySource) => [source, ...(source.additionalSources ?? [])];
export type PublishedGis = {
  schema: 'dear-gis/v2';
  records: GeometryRecord[];
  scenarios: Record<string, ScenarioEdit[]>;
  installedSources?: string[];
};
const legacyRecords = storageKeys.legacyRecords,
  prefix = storageKeys.legacyScenarioEdits;
export function readPublishedGis(storage: Storage = localStorage): PublishedGis {
  const text = storage.getItem(publishedGisKey);
  if (text) {
    const raw = JSON.parse(text) as PublishedGis;
    if (
      raw?.schema !== 'dear-gis/v2' ||
      !Array.isArray(raw.records) ||
      !raw.scenarios ||
      typeof raw.scenarios !== 'object' ||
      Array.isArray(raw.scenarios) ||
      !Object.values(raw.scenarios).every(Array.isArray) ||
      (raw.installedSources !== undefined &&
        (!Array.isArray(raw.installedSources) ||
          !raw.installedSources.every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))))
    )
      throw new Error('Invalid GIS workspace');
    return { ...raw, records: restoreGeometryRecords(raw.records) };
  }
  const records = restoreGeometryRecords(JSON.parse(storage.getItem(legacyRecords) ?? '[]')),
    scenarios: Record<string, ScenarioEdit[]> = {};
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(prefix)) {
      try {
        const entries = JSON.parse(storage.getItem(key) ?? '[]');
        if (Array.isArray(entries)) scenarios[key.slice(prefix.length)] = entries;
      } catch {
        /* Preserve invalid legacy sources. */
      }
    }
  }
  return { schema: 'dear-gis/v2', records, scenarios };
}
export function writePublishedGis(next: PublishedGis, storage: Storage = localStorage): void {
  validateGeometryStorageBudget(next.records);
  const text = JSON.stringify(next);
  if (new TextEncoder().encode(text).byteLength > 5_000_000) throw new Error('GIS storage budget exceeded');
  storage.setItem(publishedGisKey, text);
  try {
    storage.removeItem(legacyRecords);
    for (const version of Object.keys(next.scenarios)) storage.removeItem(prefix + version);
  } catch {
    /* Canonical publication succeeded. */
  }
}
/** One atomic installation per source revision. Later edits/deletions are retained on reload. */
export function installPreparedRecords(source: PreparedGeometrySource, storage: Storage = localStorage): PublishedGis {
  const stored = readPublishedGis(storage);
  const next = withPreparedRecords(source, stored);
  if (next !== stored) writePublishedGis(next, storage);
  return next;
}

function withPreparedRecords(source: PreparedGeometrySource, stored: PublishedGis): PublishedGis {
  // Keep locally reviewed records when a prepared source leaves the active dataset.
  // Hide them without deleting edits; preserve installation history so deleted records stay deleted.
  const offered = new Set(preparedSources(source).map((item) => item.id));
  const installed = new Set(stored.installedSources ?? []);
  let changed = false;
  const records = stored.records.map((record) => {
    const properties = record.feature.properties,
      sourceId = String(properties.sourceDatasetId ?? '');
    const previousVisibility = properties.dearInactiveSourceVisibility;
    if (installed.has(sourceId) && !offered.has(sourceId) && typeof previousVisibility !== 'boolean') {
      changed = true;
      return {
        ...record,
        visible: false,
        feature: { ...record.feature, properties: { ...properties, dearInactiveSourceVisibility: record.visible } }
      };
    }
    if (offered.has(sourceId) && typeof previousVisibility === 'boolean') {
      changed = true;
      const restored = { ...properties };
      delete restored.dearInactiveSourceVisibility;
      return { ...record, visible: previousVisibility, feature: { ...record.feature, properties: restored } };
    }
    return record;
  });
  const current = changed ? { ...stored, records } : stored;
  const pending = preparedSources(source).filter((item) => !installed.has(item.id));
  if (!pending.length) {
    return current;
  }
  const ids = new Set(current.records.map((record) => record.id));
  const additions = pending
    .flatMap((item) => item.records)
    .filter((record) => {
      if (ids.has(record.id)) return false;
      ids.add(record.id);
      return true;
    });
  const next = {
    ...current,
    records: [...current.records, ...additions],
    installedSources: [...(current.installedSources ?? []), ...pending.map((item) => item.id)]
  };
  return next;
}

/** Another tab (e.g. a resident submitting a report) may have written since `base` was
 * read. Keep its changes and apply only what this tab added, changed or removed. */
export function mergeRecords(
  stored: GeometryRecord[],
  base: GeometryRecord[],
  local: GeometryRecord[]
): GeometryRecord[] {
  const before = new Map(base.map((record) => [record.id, gisValueKey(record)]));
  const kept = new Set(local.map((record) => record.id));
  const out = stored.filter((record) => !(before.has(record.id) && !kept.has(record.id)));
  const index = new Map(out.map((record, i) => [record.id, i]));
  for (const record of local) {
    if (before.get(record.id) === gisValueKey(record)) continue;
    const at = index.get(record.id);
    if (at === undefined) out.push(record);
    else out[at] = record;
  }
  return out;
}
/** Authoritative async record merge/commit into IndexedDB (with best-effort localStorage mirror). */
export async function writePublishedRecordsAsync(
  records: GeometryRecord[],
  base?: GeometryRecord[],
  storage: Storage = localStorage
): Promise<GeometryRecord[]> {
  validateGeometryStorageBudget(records);
  const committed = await syncPublishedRecordsToIdb({
    storage,
    records,
    base,
    mirrorLegacy: true
  });
  return committed.records;
}

/** Returns proposed records immediately while committing authoritatively into IndexedDB (never overwrites IDB from stale localStorage). */
export function writePublishedRecords(records: GeometryRecord[], base?: GeometryRecord[]): GeometryRecord[] {
  validateGeometryStorageBudget(records);
  void syncPublishedRecordsToIdb({
    records,
    base,
    mirrorLegacy: true
  }).catch(() => undefined);
  return records;
}

/** Authoritative async append-only edit merge into IndexedDB (never touches GIS records). */
export async function writePublishedEditsAsync(
  version: string,
  edits: ScenarioEdit[],
  storage: Storage = localStorage
): Promise<ScenarioEdit[]> {
  const result = await syncPublishedEditsToIdb({
    storage,
    datasetVersion: version,
    edits,
    mirrorLegacy: true
  });
  return result.edits;
}

/** The edit log is append-only, so concurrent tabs merge by id inside IndexedDB without losing entries or clobbering GIS records. */
export function writePublishedEdits(version: string, edits: ScenarioEdit[]): ScenarioEdit[] {
  void syncPublishedEditsToIdb({
    datasetVersion: version,
    edits,
    mirrorLegacy: true
  }).catch(() => undefined);
  return edits;
}
export function publishGisDraft(
  version: string,
  baseRecords: GeometryRecord[],
  baseEdits: ScenarioEdit[],
  records: GeometryRecord[],
  edits: ScenarioEdit[],
  storage: Storage = localStorage
): void {
  const current = readPublishedGis(storage);
  if (
    gisValueKey(current.records) !== gisValueKey(baseRecords) ||
    gisValueKey(current.scenarios[version] ?? []) !== gisValueKey(baseEdits)
  )
    throw new Error('GIS_CONFLICT');
  writePublishedGis(
    {
      ...current,
      records,
      scenarios: { ...current.scenarios, [version]: edits }
    },
    storage
  );
}
export async function publishGisDraftAsync(
  version: string,
  baseRecords: GeometryRecord[],
  baseEdits: ScenarioEdit[],
  records: GeometryRecord[],
  edits: ScenarioEdit[],
  storage: Storage = localStorage
): Promise<void> {
  validateGeometryStorageBudget(records);
  await publishGisDraftToIdb({
    storage,
    datasetVersion: version,
    baseRecords,
    baseEdits,
    records,
    edits,
    mirrorLegacy: true
  });
}
