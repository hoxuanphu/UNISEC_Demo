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
  mirroredLegacyFingerprint?: string;
  /** False once a mirror write failed/skipped (e.g. >5 MB quota) or mirrorLegacy=false; prevents stale localStorage from overwriting IDB. */
  legacyMirrorOk?: boolean;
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
    sourceOverride?: GisSnapshot;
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
      let externalLegacy: GisSnapshot | null = null;
      let externalFingerprint: string | null = null;
      try {
        externalLegacy = readLegacyGis(storage);
        externalFingerprint = canonicalGisKey({
          records: externalLegacy.records,
          scenarios: externalLegacy.scenarios,
          installedSources: externalLegacy.installedSources ?? []
        });
      } catch {
        externalLegacy = null;
      }
      const knownMirrored = existingMeta.meta.mirroredLegacyFingerprint ?? existingMeta.meta.sourceFingerprint;
      // Only reconcile an out-of-band legacy localStorage write when the legacy mirror was still in sync.
      // Once IDB has diverged (e.g. >5 MB quota failure or mirrorLegacy: false), stale localStorage must never overwrite IDB.
      if (
        existingMeta.meta.legacyMirrorOk !== false &&
        externalLegacy &&
        externalFingerprint &&
        externalFingerprint !== existingMeta.meta.sourceFingerprint &&
        externalFingerprint !== knownMirrored
      ) {
        const nextVersion = existingMeta.meta.version + 1;
        await db.transaction(ALL_GIS_STORES, 'readwrite', async (tx) => {
          const ops: Array<Promise<unknown>> = [
            writeRecordsToTx(tx, externalLegacy!.records),
            tx.store('scenarioEdits').clear()
          ];
          for (const [datasetVersion, edits] of Object.entries(externalLegacy!.scenarios)) {
            ops.push(tx.store('scenarioEdits').put({ datasetVersion, edits }));
          }
          const nextMeta: GisMetaRecord = {
            ...existingMeta.meta!,
            version: nextVersion,
            recordOrder: externalLegacy!.records.map((r) => r.id),
            installedSources: externalLegacy!.installedSources ?? existingMeta.meta!.installedSources,
            sourceFingerprint: externalFingerprint!,
            mirroredLegacyFingerprint: externalFingerprint!,
            legacyMirrorOk: true
          };
          ops.push(tx.store('gisMeta').put(nextMeta as unknown as Record<string, unknown>));
          await Promise.all(ops);
        });
        broadcastGisSync(nextVersion);
        return { status: 'migrated', recordCount: externalLegacy.records.length, version: nextVersion };
      }
      return {
        status: 'already-migrated',
        recordCount: existingMeta.meta.recordOrder.length,
        version: existingMeta.meta.version
      };
    }

    const source = options.sourceOverride ?? readLegacyGis(storage);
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
    const latestLegacy = options.sourceOverride ?? readLegacyGis(storage);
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
        sourceFingerprint: fingerprint,
        mirroredLegacyFingerprint: fingerprint,
        legacyMirrorOk: true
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

/**
 * Atomic draft publication with optimistic concurrency check (`GIS_CONFLICT`).
 * Commits categorized GIS records, scenario edits and bumped version in one IndexedDB transaction,
 * optionally mirrors to legacy storage for demo compatibility, and broadcasts to sibling tabs.
 */
export async function publishGisDraftAsync(options: {
  db?: DearLocalDatabase;
  storage?: Storage;
  datasetVersion: string;
  baseRecords: GeometryRecord[];
  baseEdits: ScenarioEdit[];
  records: GeometryRecord[];
  edits: ScenarioEdit[];
  mirrorLegacy?: boolean;
}): Promise<GisSnapshot> {
  const db = options.db ?? getDefaultDearDatabase();
  const storage = options.storage ?? localStorage;
  const mirrorLegacy = options.mirrorLegacy !== false;

  // Capture pre-publish legacy baseline and mirror synchronously (without gating on localStorage
  // conflict or failing on quota) so immediate demo readers observe the publish, while rolling back
  // if the authoritative IndexedDB transaction rejects (e.g. GIS_CONFLICT).
  let prevLegacyRaw: string | null | undefined;
  let prePublishLegacy: GisSnapshot | undefined;
  let optimisticMirroredOk = false;
  if (mirrorLegacy) {
    prevLegacyRaw = storage.getItem(storageKeys.publishedGis);
    try {
      prePublishLegacy = readLegacyGis(storage);
    } catch {
      prePublishLegacy = undefined;
    }
    optimisticMirroredOk = mirrorToLegacyStorage(
      {
        schema: 'dear-gis/v2',
        version: 0,
        records: options.records,
        scenarios: { ...(prePublishLegacy?.scenarios ?? {}), [options.datasetVersion]: options.edits },
        ...(prePublishLegacy?.installedSources ? { installedSources: prePublishLegacy.installedSources } : {})
      },
      storage
    );
  }

  try {
    const existingMeta = await db.transaction(['gisMeta'], 'readonly', (tx) =>
      tx.store('gisMeta').get<GisMetaRecord>('gis')
    );
    if (!existingMeta || existingMeta.activeStore !== 'indexeddb') {
      await migrateLegacyGis({ db, storage, sourceOverride: prePublishLegacy });
    }

    // Commit atomically in IndexedDB with optimistic concurrency strictly against IDB state.
    const committed = await db.transaction(ALL_GIS_STORES, 'readwrite', async (tx) => {
      const { meta: currentMeta, snapshot } = await readIdbSnapshot(tx);
      if (
        canonicalGisKey(snapshot.records) !== canonicalGisKey(options.baseRecords) ||
        canonicalGisKey(snapshot.scenarios[options.datasetVersion] ?? []) !== canonicalGisKey(options.baseEdits)
      ) {
        throw new Error('GIS_CONFLICT');
      }
      const nextVersion = (currentMeta?.version ?? 0) + 1;
      const mergedScenarios = { ...snapshot.scenarios, [options.datasetVersion]: options.edits };
      const installedSources = currentMeta?.installedSources ?? [];
      const committedSnapshot: GisSnapshot = {
        schema: 'dear-gis/v2',
        version: nextVersion,
        records: options.records,
        scenarios: mergedScenarios,
        ...(installedSources.length ? { installedSources } : {})
      };
      const mirroredOk = mirrorLegacy ? mirrorToLegacyStorage(committedSnapshot, storage) : false;
      const committedFp = canonicalGisKey({
        records: committedSnapshot.records,
        scenarios: committedSnapshot.scenarios,
        installedSources
      });
      const nextMeta: GisMetaRecord = {
        id: 'gis',
        activeStore: 'indexeddb',
        version: nextVersion,
        migratedVersion: currentMeta?.migratedVersion ?? 1,
        recordOrder: options.records.map((r) => r.id),
        installedSources,
        sourceFingerprint: currentMeta?.sourceFingerprint,
        mirroredLegacyFingerprint: mirroredOk ? committedFp : currentMeta?.mirroredLegacyFingerprint,
        legacyMirrorOk: mirrorLegacy ? mirroredOk && optimisticMirroredOk : false
      };
      await Promise.all([
        writeRecordsToTx(tx, options.records),
        tx.store('scenarioEdits').put({ datasetVersion: options.datasetVersion, edits: options.edits }),
        tx.store('gisMeta').put(nextMeta as unknown as Record<string, unknown>)
      ]);
      return committedSnapshot;
    });

    broadcastGisSync(committed.version);
    return committed;
  } catch (error) {
    if (mirrorLegacy && prevLegacyRaw !== undefined) {
      try {
        if (prevLegacyRaw === null) storage.removeItem(storageKeys.publishedGis);
        else storage.setItem(storageKeys.publishedGis, prevLegacyRaw);
      } catch {
        /* Best-effort rollback of optimistic mirror. */
      }
    }
    throw error;
  }
}

/** Sync a direct record list write into IndexedDB (used by async session persistence and saved routes). */
export async function syncPublishedRecordsToIdb(options: {
  db?: DearLocalDatabase;
  storage?: Storage;
  records: GeometryRecord[];
  scenarios?: Record<string, ScenarioEdit[]>;
  installedSources?: string[];
}): Promise<number> {
  const db = options.db ?? getDefaultDearDatabase();
  const storage = options.storage ?? localStorage;
  const meta = await db.transaction(['gisMeta'], 'readonly', (tx) => tx.store('gisMeta').get<GisMetaRecord>('gis'));
  if (!meta || meta.activeStore !== 'indexeddb') {
    await migrateLegacyGis({ db, storage }).catch(() => undefined);
  }
  const version = await db.transaction(ALL_GIS_STORES, 'readwrite', async (tx) => {
    const currentMeta = await tx.store('gisMeta').get<GisMetaRecord>('gis');
    const nextVersion = (currentMeta?.version ?? 0) + 1;
    const ops: Array<Promise<unknown>> = [writeRecordsToTx(tx, options.records)];
    if (options.scenarios) {
      ops.push(tx.store('scenarioEdits').clear());
      for (const [datasetVersion, edits] of Object.entries(options.scenarios)) {
        ops.push(tx.store('scenarioEdits').put({ datasetVersion, edits }));
      }
    }
    const installedSources = options.installedSources ?? currentMeta?.installedSources ?? [];
    const nextMeta: GisMetaRecord = {
      id: 'gis',
      activeStore: 'indexeddb',
      version: nextVersion,
      migratedVersion: currentMeta?.migratedVersion ?? 1,
      recordOrder: options.records.map((r) => r.id),
      installedSources,
      sourceFingerprint: currentMeta?.sourceFingerprint,
      mirroredLegacyFingerprint: options.scenarios
        ? canonicalGisKey({ records: options.records, scenarios: options.scenarios, installedSources })
        : currentMeta?.mirroredLegacyFingerprint
    };
    ops.push(tx.store('gisMeta').put(nextMeta as unknown as Record<string, unknown>));
    await Promise.all(ops);
    return nextVersion;
  });
  broadcastGisSync(version);
  return version;
}

/** Compute exact diff between IndexedDB and legacy storage before any rollback decision. */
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
