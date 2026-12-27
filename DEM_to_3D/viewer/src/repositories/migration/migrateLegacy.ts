import type { ScenarioEdit } from '../../domain/response/scenarioEdits';
import { validateGeometryBudget } from '../../geo/vector/geometryBudget';
import { GEOMETRY_LIMITS, textBytes } from '../../geo/vector/limits';
import { GeometryError, isPolygon, type GeometryRecord } from '../../geo/vector/types';
import { validateGeometry } from '../../geo/vector/validateGeometry';
import { storageKeys } from '../../shared/storage/storageKeys';
import {
  getDefaultDearDatabase,
  type DearLocalDatabase,
  type DearStoreName,
  type DearTransaction
} from '../local/database';

const GIS_SYNC_CHANNEL = 'dear:gis-sync';
const GIS_RECORD_STORES: readonly DearStoreName[] = ['gisLayers', 'landslides', 'savedRoutes', 'fieldReports'];
const ALL_GIS_STORES: readonly DearStoreName[] = [...GIS_RECORD_STORES, 'scenarioEdits', 'gisMeta', 'migrationState'];

export type GisSnapshot = {
  schema: 'dear-gis/v2';
  version: number;
  records: GeometryRecord[];
  scenarios: Record<string, ScenarioEdit[]>;
  installedSources?: string[];
};

export type GisMetaRecord = {
  id: 'gis';
  activeStore: 'legacy' | 'indexeddb';
  version: number;
  migratedVersion: number;
  recordOrder: string[];
  installedSources: string[];
  sourceFingerprint?: string;
};

export type MigrationStateRecord = {
  id: 'legacy-gis-v2';
  status: 'in-progress' | 'verified' | 'source-changed';
  sourceFingerprint: string;
  totalRecords: number;
  migratedIds: string[];
  startedAt: string;
  updatedAt: string;
};

export type MigrationResult = {
  status: 'migrated' | 'already-migrated' | 'source-changed';
  recordCount: number;
  version: number;
};

export type GisReconciliationDelta = {
  addedRecordIds: string[];
  updatedRecordIds: string[];
  removedRecordIds: string[];
  scenarioVersionsChanged: string[];
  indexedDbSnapshot: GisSnapshot;
  legacySnapshot: GisSnapshot;
};

/** Canonical key ignoring object property order while keeping array order intact. */
export function canonicalGisKey(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );
}

export function classifyRecordStore(
  record: GeometryRecord
): 'landslides' | 'savedRoutes' | 'fieldReports' | 'gisLayers' {
  const props = record.feature.properties;
  if (props.dearLandslideArea != null) return 'landslides';
  if (props.dearSavedRoute != null) return 'savedRoutes';
  if (props.dearSubmission != null || props.dearObservation != null) return 'fieldReports';
  return 'gisLayers';
}

function validateStoredRecords(raw: unknown): GeometryRecord[] {
  if (!Array.isArray(raw) || raw.length > GEOMETRY_LIMITS.features) throw new GeometryError('storage');
  validateGeometryBudget(raw.map((record) => record?.feature?.geometry));
  const ids = new Set<string>();
  let aois = 0;
  return raw.map((record) => {
    if (
      !record ||
      typeof record.id !== 'string' ||
      ids.has(record.id) ||
      typeof record.name !== 'string' ||
      !['aoi', 'reference', 'footprint'].includes(record.role) ||
      typeof record.visible !== 'boolean' ||
      typeof record.source?.name !== 'string' ||
      !['KML', 'WKT', 'GeoJSON', 'coordinate', 'drawing'].includes(record.source?.format) ||
      typeof record.source?.importedAt !== 'string' ||
      !Number.isFinite(Date.parse(record.source.importedAt))
    ) {
      throw new GeometryError('storage');
    }
    ids.add(record.id);
    const geometry = validateGeometry(record.feature?.geometry);
    if (record.role !== 'reference' && !isPolygon(geometry)) throw new GeometryError('storage');
    if (record.role === 'aoi' && ++aois > 1) throw new GeometryError('storage');
    const properties = record.feature?.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) throw new GeometryError('storage');
    const featureId = record.feature?.id;
    if (
      featureId !== undefined &&
      typeof featureId !== 'string' &&
      !(typeof featureId === 'number' && Number.isFinite(featureId))
    ) {
      throw new GeometryError('storage');
    }
    return {
      ...record,
      feature: {
        type: 'Feature' as const,
        geometry,
        properties,
        ...(featureId === undefined ? {} : { id: featureId })
      }
    };
  });
}

function readLegacyGis(storage: Storage): GisSnapshot {
  const text = storage.getItem(storageKeys.publishedGis);
  if (text) {
    const raw = JSON.parse(text) as GisSnapshot;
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
    ) {
      throw new Error('Invalid GIS workspace');
    }
    return {
      schema: 'dear-gis/v2',
      version: 0,
      records: validateStoredRecords(raw.records),
      scenarios: raw.scenarios,
      ...(raw.installedSources ? { installedSources: raw.installedSources } : {})
    };
  }
  const records = validateStoredRecords(JSON.parse(storage.getItem(storageKeys.legacyRecords) ?? '[]'));
  const scenarios: Record<string, ScenarioEdit[]> = {};
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(storageKeys.legacyScenarioEdits)) {
      try {
        const entries = JSON.parse(storage.getItem(key) ?? '[]');
        if (Array.isArray(entries)) scenarios[key.slice(storageKeys.legacyScenarioEdits.length)] = entries;
      } catch {
        /* Preserve unreadable legacy scenario logs. */
      }
    }
  }
  return { schema: 'dear-gis/v2', version: 0, records, scenarios };
}

function mirrorToLegacyStorage(snapshot: GisSnapshot, storage: Storage): boolean {
  const payload = {
    schema: 'dear-gis/v2' as const,
    records: snapshot.records,
    scenarios: snapshot.scenarios,
    ...(snapshot.installedSources?.length ? { installedSources: snapshot.installedSources } : {})
  };
  const text = JSON.stringify(payload);
  if (textBytes(text) > 5_000_000) return false;
  try {
    storage.setItem(storageKeys.publishedGis, text);
    return true;
  } catch {
    /* IndexedDB remains the authoritative local store when localStorage is full. */
    return false;
  }
}

async function readIdbSnapshot(
  tx: DearTransaction
): Promise<{ meta: GisMetaRecord | undefined; snapshot: GisSnapshot }> {
  // Issue all IDB requests synchronously in one batch so real browser transactions never auto-commit mid-read.
  const metaPromise = tx.store('gisMeta').get<GisMetaRecord>('gis');
  const editRowsPromise = tx.store('scenarioEdits').getAll<{ datasetVersion: string; edits: ScenarioEdit[] }>();
  const bucketPromises = GIS_RECORD_STORES.map((name) => tx.store(name).getAll<GeometryRecord>());
  const [meta, editRows, ...buckets] = await Promise.all([metaPromise, editRowsPromise, ...bucketPromises]);
  const byId = new Map<string, GeometryRecord>();
  for (const list of buckets) {
    for (const record of list) byId.set(record.id, record);
  }
  const ordered: GeometryRecord[] = [];
  const seen = new Set<string>();
  for (const id of meta?.recordOrder ?? []) {
    const hit = byId.get(id);
    if (hit && !seen.has(id)) {
      ordered.push(hit);
      seen.add(id);
    }
  }
  for (const [id, record] of byId.entries()) {
    if (!seen.has(id)) ordered.push(record);
  }
  const scenarios: Record<string, ScenarioEdit[]> = {};
  for (const row of editRows) scenarios[row.datasetVersion] = row.edits;
  return {
    meta,
    snapshot: {
      schema: 'dear-gis/v2',
      version: meta?.version ?? 0,
      records: ordered,
      scenarios,
      ...(meta?.installedSources?.length ? { installedSources: meta.installedSources } : {})
    }
  };
}

function writeRecordsToTx(tx: DearTransaction, records: GeometryRecord[]): Promise<void[]> {
  // Queue clears and puts synchronously in FIFO order within the active IDB transaction.
  const ops: Array<Promise<void>> = GIS_RECORD_STORES.map((name) => tx.store(name).clear());
  for (const record of records) {
    const storeName = classifyRecordStore(record);
    ops.push(tx.store(storeName).put(record as unknown as Record<string, unknown>));
  }
  return Promise.all(ops);
}

function broadcastGisSync(version: number): void {
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(GIS_SYNC_CHANNEL);
      channel.postMessage({ type: 'gis-committed', version });
      channel.close();
    } catch {
      /* Ignore restricted channel environments. */
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(GIS_SYNC_CHANNEL, { detail: { version } }));
  }
}

export function subscribeGisSync(listener: () => void): () => void {
  const onEvent = () => listener();
  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(GIS_SYNC_CHANNEL);
      channel.addEventListener('message', onEvent);
    } catch {
      channel = null;
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener(GIS_SYNC_CHANNEL, onEvent);
  }
  return () => {
    channel?.removeEventListener('message', onEvent);
    channel?.close();
    if (typeof window !== 'undefined') {
      window.removeEventListener(GIS_SYNC_CHANNEL, onEvent);
    }
  };
}

let migrationMutex: Promise<unknown> = Promise.resolve();
async function withSingleWriterLock<T>(work: () => Promise<T>): Promise<T> {
  const run = async () => {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return navigator.locks.request('dear-gis-migration', work);
    }
    return work();
  };
  const next = migrationMutex.then(run, run);
  migrationMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Resumable, batched, verified migration from legacy `dear.gis.v2` / `dear.geodata.v1`
 * into structured IndexedDB object stores. Never auto-deletes legacy localStorage.
 */
export async function migrateLegacyGis(
  options: {
    db?: DearLocalDatabase;
    storage?: Storage;
    batchSize?: number;
    onBatchWritten?: (batchIndex: number, migratedCount: number) => void;
  } = {}
): Promise<MigrationResult> {
  const db = options.db ?? getDefaultDearDatabase();
  const storage = options.storage ?? localStorage;
  const batchSize = Math.max(1, options.batchSize ?? 25);

  return withSingleWriterLock(async () => {
    const existingMeta = await db.transaction(['gisMeta', 'migrationState'], 'readonly', async (tx) => {
      const [meta, state] = await Promise.all([
        tx.store('gisMeta').get<GisMetaRecord>('gis'),
        tx.store('migrationState').get<MigrationStateRecord>('legacy-gis-v2')
      ]);
      return { meta, state };
    });
    if (existingMeta.meta?.activeStore === 'indexeddb' && existingMeta.state?.status === 'verified') {
      // A legacy tab may have appended records during cutover. Import additions
      // only while the original snapshot is pristine. Never replay a mirror over
      // a later IDB revision, resurrect a deletion, or replace the edit log.
      const initial = existingMeta.meta;
      if (initial.version === initial.migratedVersion) {
        let external: GisSnapshot | undefined;
        try {
          external = readLegacyGis(storage);
        } catch {
          /* IDB is already verified. */
        }
        if (external && external.records.length > initial.recordOrder.length) {
          const incoming = external.records;
          const added = await db.transaction(ALL_GIS_STORES, 'readwrite', async (tx) => {
            const { meta, snapshot } = await readIdbSnapshot(tx);
            if (!meta || meta.activeStore !== 'indexeddb' || meta.version !== initial.version) return false;
            const byId = new Map(incoming.map((r) => [r.id, r]));
            if (snapshot.records.some((r) => canonicalGisKey(byId.get(r.id)) !== canonicalGisKey(r))) return false;
            const existing = new Set(snapshot.records.map((r) => r.id));
            for (const r of incoming) {
              if (!existing.has(r.id)) await tx.store(classifyRecordStore(r)).put({ ...r });
            }
            await tx
              .store('gisMeta')
              .put({ ...meta, version: meta.version + 1, recordOrder: incoming.map((r) => r.id) });
            return true;
          });
          if (added) {
            broadcastGisSync(initial.version + 1);
            return { status: 'migrated', recordCount: incoming.length, version: initial.version + 1 };
          }
        }
      }
      return {
        status: 'already-migrated',
        recordCount: existingMeta.meta.recordOrder.length,
        version: existingMeta.meta.version
      };
    }

    const source = readLegacyGis(storage);
    const fingerprint = canonicalGisKey({
      records: source.records,
      scenarios: source.scenarios,
      installedSources: source.installedSources ?? []
    });
    const now = new Date().toISOString();

    const prevState = existingMeta.state;
    const resumingSameSource = prevState?.sourceFingerprint === fingerprint;
    if (!resumingSameSource && prevState) {
      // Clear partial records from a previous aborted/changed migration so deleted records cannot resurrect.
      await db.transaction([...GIS_RECORD_STORES, 'migrationState'], 'readwrite', async (tx) => {
        const ops: Array<Promise<void>> = GIS_RECORD_STORES.map((name) => tx.store(name).clear());
        const resetProgress: MigrationStateRecord = {
          id: 'legacy-gis-v2',
          status: 'in-progress',
          sourceFingerprint: fingerprint,
          totalRecords: source.records.length,
          migratedIds: [],
          startedAt: now,
          updatedAt: now
        };
        ops.push(tx.store('migrationState').put(resetProgress as unknown as Record<string, unknown>));
        await Promise.all(ops);
      });
    }
    const migratedSet = new Set<string>(resumingSameSource ? prevState.migratedIds : []);

    const remaining = source.records.filter((record) => !migratedSet.has(record.id));
    let batchIndex = 0;
    for (let offset = 0; offset < remaining.length; offset += batchSize) {
      const batch = remaining.slice(offset, offset + batchSize);
      await db.transaction([...GIS_RECORD_STORES, 'migrationState'], 'readwrite', async (tx) => {
        const ops: Array<Promise<void>> = [];
        for (const record of batch) {
          ops.push(tx.store(classifyRecordStore(record)).put(record as unknown as Record<string, unknown>));
          migratedSet.add(record.id);
        }
        const progress: MigrationStateRecord = {
          id: 'legacy-gis-v2',
          status: 'in-progress',
          sourceFingerprint: fingerprint,
          totalRecords: source.records.length,
          migratedIds: [...migratedSet],
          startedAt: prevState?.startedAt ?? now,
          updatedAt: new Date().toISOString()
        };
        ops.push(tx.store('migrationState').put(progress as unknown as Record<string, unknown>));
        await Promise.all(ops);
      });
      options.onBatchWritten?.(batchIndex++, migratedSet.size);
    }

    // Write scenario edits in one transaction before verification.
    await db.transaction(['scenarioEdits', 'migrationState'], 'readwrite', async (tx) => {
      const ops: Array<Promise<void>> = [tx.store('scenarioEdits').clear()];
      for (const [datasetVersion, edits] of Object.entries(source.scenarios)) {
        ops.push(tx.store('scenarioEdits').put({ datasetVersion, edits }));
      }
      const progress: MigrationStateRecord = {
        id: 'legacy-gis-v2',
        status: 'in-progress',
        sourceFingerprint: fingerprint,
        totalRecords: source.records.length,
        migratedIds: [...migratedSet],
        startedAt: prevState?.startedAt ?? now,
        updatedAt: new Date().toISOString()
      };
      ops.push(tx.store('migrationState').put(progress as unknown as Record<string, unknown>));
      await Promise.all(ops);
    });

    // Re-read legacy storage to verify no older tab wrote during migration before cutover.
    const latestLegacy = readLegacyGis(storage);
    const latestFingerprint = canonicalGisKey({
      records: latestLegacy.records,
      scenarios: latestLegacy.scenarios,
      installedSources: latestLegacy.installedSources ?? []
    });
    if (latestFingerprint !== fingerprint) {
      await db.transaction(['migrationState'], 'readwrite', async (tx) => {
        await tx.store('migrationState').put({
          id: 'legacy-gis-v2',
          status: 'source-changed',
          sourceFingerprint: fingerprint,
          totalRecords: source.records.length,
          migratedIds: [...migratedSet],
          startedAt: prevState?.startedAt ?? now,
          updatedAt: new Date().toISOString()
        });
      });
      return { status: 'source-changed', recordCount: source.records.length, version: 0 };
    }

    // Verify full IDB parity before flipping activeStore to 'indexeddb'.
    const version = await db.transaction(ALL_GIS_STORES, 'readwrite', async (tx) => {
      const { snapshot } = await readIdbSnapshot(tx);
      const idbById = new Map(snapshot.records.map((r) => [r.id, r]));
      const ordered = source.records.map((r) => idbById.get(r.id)).filter((r): r is GeometryRecord => !!r);
      const idbFingerprint = canonicalGisKey({
        records: ordered,
        scenarios: snapshot.scenarios,
        installedSources: source.installedSources ?? []
      });
      if (
        snapshot.records.length !== source.records.length ||
        ordered.length !== source.records.length ||
        idbFingerprint !== fingerprint
      ) {
        throw new Error('Migration verification mismatch');
      }
      const nextVersion = 1;
      const meta: GisMetaRecord = {
        id: 'gis',
        activeStore: 'indexeddb',
        version: nextVersion,
        migratedVersion: nextVersion,
        recordOrder: source.records.map((r) => r.id),
        installedSources: source.installedSources ?? [],
        sourceFingerprint: fingerprint
      };
      const verified: MigrationStateRecord = {
        id: 'legacy-gis-v2',
        status: 'verified',
        sourceFingerprint: fingerprint,
        totalRecords: source.records.length,
        migratedIds: source.records.map((r) => r.id),
        startedAt: prevState?.startedAt ?? now,
        updatedAt: new Date().toISOString()
      };
      await Promise.all([
        tx.store('gisMeta').put(meta as unknown as Record<string, unknown>),
        tx.store('migrationState').put(verified as unknown as Record<string, unknown>)
      ]);
      return nextVersion;
    });

    broadcastGisSync(version);
    return { status: 'migrated', recordCount: source.records.length, version };
  });
}

export async function readPublishedGisAsync(
  options: {
    db?: DearLocalDatabase;
    storage?: Storage;
  } = {}
): Promise<GisSnapshot> {
  const db = options.db ?? getDefaultDearDatabase();
  const storage = options.storage ?? localStorage;
  const { meta, snapshot } = await db.transaction(ALL_GIS_STORES, 'readonly', (tx) => readIdbSnapshot(tx));
  if (meta?.activeStore === 'indexeddb') {
    return snapshot;
  }
  return readLegacyGis(storage);
}

function mergeRecords3Way(stored: GeometryRecord[], base: GeometryRecord[], local: GeometryRecord[]): GeometryRecord[] {
  const before = new Map(base.map((record) => [record.id, canonicalGisKey(record)]));
  const kept = new Set(local.map((record) => record.id));
  const out = stored.filter((record) => !(before.has(record.id) && !kept.has(record.id)));
  const index = new Map(out.map((record, i) => [record.id, i]));
  for (const record of local) {
    if (before.get(record.id) === canonicalGisKey(record)) continue;
    const at = index.get(record.id);
    if (at === undefined) out.push(record);
    else out[at] = record;
  }
  return out;
}

const dbWriteQueues = new WeakMap<DearLocalDatabase, Promise<void>>();

function enqueueGisWrite<T>(db: DearLocalDatabase, work: () => Promise<T>): Promise<T> {
  const prev = dbWriteQueues.get(db) ?? Promise.resolve();
  const next = prev.then(work, work);
  dbWriteQueues.set(
    db,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}

type GisWriteOptions = { db?: DearLocalDatabase; storage?: Storage; mirrorLegacy?: boolean };

/** Serialize legacy cutover and use one read-modify-write transaction per change.
 * A failed verification, conflict or aborted transaction must never publish a mirror.
 */
async function commitGis(
  options: GisWriteOptions,
  change: (current: GisSnapshot) => GisSnapshot,
  editVersion?: string
): Promise<GisSnapshot> {
  const db = options.db ?? getDefaultDearDatabase();
  return enqueueGisWrite(db, async () => {
    const active = await db.transaction(['gisMeta'], 'readonly', (tx) => tx.store('gisMeta').get<GisMetaRecord>('gis'));
    if (active?.activeStore !== 'indexeddb') {
      const result = await migrateLegacyGis({ db, storage: options.storage });
      if (result.status === 'source-changed') throw new Error('GIS_CONFLICT');
    }
    const { committed, changed } = await db.transaction(ALL_GIS_STORES, 'readwrite', async (tx) => {
      const { meta, snapshot } = await readIdbSnapshot(tx);
      if (meta?.activeStore !== 'indexeddb') throw new Error('GIS_CONFLICT');
      const proposed = change(snapshot);
      if (proposed === snapshot) return { committed: snapshot, changed: false };
      const next = { ...proposed, version: meta.version + 1 };
      const recordsChanged = next.records !== snapshot.records;
      const tasks: Promise<unknown>[] = [];
      if (recordsChanged) tasks.push(writeRecordsToTx(tx, next.records));
      if (editVersion !== undefined)
        tasks.push(tx.store('scenarioEdits').put({ datasetVersion: editVersion, edits: next.scenarios[editVersion] }));
      tasks.push(
        tx.store('gisMeta').put({
          ...meta,
          version: next.version,
          recordOrder: next.records.map((r) => r.id),
          installedSources: next.installedSources ?? []
        })
      );
      await Promise.all(tasks);
      return { committed: next, changed: true };
    });
    // Opening a workspace whose sources are installed is not a revision: no mirror, no announcement.
    if (!changed) return committed;
    if (options.mirrorLegacy !== false) {
      try {
        mirrorToLegacyStorage(committed, options.storage ?? localStorage);
      } catch {
        /* Access to storage itself may be denied. */
      }
    }
    broadcastGisSync(committed.version);
    return committed;
  });
}

export function publishGisDraftAsync(
  options: GisWriteOptions & {
    datasetVersion: string;
    baseRecords: GeometryRecord[];
    baseEdits: ScenarioEdit[];
    records: GeometryRecord[];
    edits: ScenarioEdit[];
  }
): Promise<GisSnapshot> {
  return commitGis(
    options,
    (snapshot) => {
      if (
        canonicalGisKey(snapshot.records) !== canonicalGisKey(options.baseRecords) ||
        canonicalGisKey(snapshot.scenarios[options.datasetVersion] ?? []) !== canonicalGisKey(options.baseEdits)
      ) {
        throw new Error('GIS_CONFLICT');
      }
      return {
        ...snapshot,
        records: options.records,
        scenarios: { ...snapshot.scenarios, [options.datasetVersion]: options.edits }
      };
    },
    options.datasetVersion
  );
}

export function syncPublishedRecordsToIdb(
  options: GisWriteOptions & {
    records: GeometryRecord[];
    base?: GeometryRecord[];
  }
): Promise<GisSnapshot> {
  return commitGis(options, (snapshot) => {
    const records =
      options.base && canonicalGisKey(snapshot.records) === canonicalGisKey(options.base)
        ? options.records
        : mergeRecords3Way(snapshot.records, options.base ?? [], options.records);
    return { ...snapshot, records };
  });
}

/** Compute installation against the committed records, never a stale compatibility copy. */
export function installGisSources(
  install: (snapshot: GisSnapshot) => Pick<GisSnapshot, 'records' | 'installedSources'>,
  options: GisWriteOptions = {}
): Promise<GisSnapshot> {
  return commitGis(options, (snapshot) => {
    const installed = install(snapshot);
    return installed === snapshot
      ? snapshot
      : { ...snapshot, records: installed.records, installedSources: installed.installedSources };
  });
}

export async function syncPublishedEditsToIdb(
  options: GisWriteOptions & {
    datasetVersion: string;
    edits: ScenarioEdit[];
  }
): Promise<{ snapshot: GisSnapshot; edits: ScenarioEdit[] }> {
  const version = options.datasetVersion;
  const snapshot = await commitGis(
    options,
    (current) => {
      const ids = new Set(options.edits.map((e) => e.id));
      const stored = (current.scenarios[version] ?? []).filter((e) => !ids.has(e.id));
      const edits = stored.length
        ? [...options.edits, ...stored].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
        : options.edits;
      return { ...current, scenarios: { ...current.scenarios, [version]: edits } };
    },
    version
  );
  return { snapshot, edits: snapshot.scenarios[version] };
}

export async function exportGisReconciliation(
  options: {
    db?: DearLocalDatabase;
    storage?: Storage;
  } = {}
): Promise<GisReconciliationDelta> {
  const db = options.db ?? getDefaultDearDatabase();
  const storage = options.storage ?? localStorage;
  const { snapshot: indexedDbSnapshot } = await db.transaction(ALL_GIS_STORES, 'readonly', (tx) => readIdbSnapshot(tx));
  const legacySnapshot = readLegacyGis(storage);
  const legacyById = new Map(legacySnapshot.records.map((r) => [r.id, canonicalGisKey(r)]));
  const idbById = new Map(indexedDbSnapshot.records.map((r) => [r.id, canonicalGisKey(r)]));

  const addedRecordIds = indexedDbSnapshot.records.filter((r) => !legacyById.has(r.id)).map((r) => r.id);
  const updatedRecordIds = indexedDbSnapshot.records
    .filter((r) => legacyById.has(r.id) && legacyById.get(r.id) !== idbById.get(r.id))
    .map((r) => r.id);
  const removedRecordIds = legacySnapshot.records.filter((r) => !idbById.has(r.id)).map((r) => r.id);

  const allVersions = new Set([...Object.keys(legacySnapshot.scenarios), ...Object.keys(indexedDbSnapshot.scenarios)]);
  const scenarioVersionsChanged = [...allVersions].filter(
    (v) => canonicalGisKey(legacySnapshot.scenarios[v] ?? []) !== canonicalGisKey(indexedDbSnapshot.scenarios[v] ?? [])
  );

  return {
    addedRecordIds,
    updatedRecordIds,
    removedRecordIds,
    scenarioVersionsChanged,
    indexedDbSnapshot,
    legacySnapshot
  };
}

/**
 * Switch activeStore back to legacy storage. Refuses silent rollback if post-migration
 * writes exist in IndexedDB until the operator explicitly exports and reconciles the delta.
 */
export async function rollbackGisToLegacy(options: {
  db?: DearLocalDatabase;
  storage?: Storage;
  reconciled: boolean;
}): Promise<void> {
  const db = options.db ?? getDefaultDearDatabase();
  await db.transaction(['gisMeta'], 'readwrite', async (tx) => {
    const meta = await tx.store('gisMeta').get<GisMetaRecord>('gis');
    if (!meta || meta.activeStore === 'legacy') return;
    if (meta.version > meta.migratedVersion && !options.reconciled) {
      throw new Error('Cannot rollback to legacy storage before reconciling post-migration writes');
    }
    await tx.store('gisMeta').put({ ...meta, activeStore: 'legacy' });
  });
}
