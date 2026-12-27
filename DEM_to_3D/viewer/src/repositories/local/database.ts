export const DEAR_DB_NAME = 'dear-local-db';
export const DEAR_DB_VERSION = 1;

export const DEAR_STORES = [
  'gisLayers',
  'landslides',
  'savedRoutes',
  'scenarioEdits',
  'fieldReports',
  'mediaBlobs',
  'outbox',
  'localOps',
  'incidents',
  'migrationState',
  'gisMeta'
] as const;

export type DearStoreName = (typeof DEAR_STORES)[number];

export interface DearObjectStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  getAll<T = unknown>(): Promise<T[]>;
  put(value: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface DearTransaction {
  store(name: DearStoreName): DearObjectStore;
}

export interface DearLocalDatabase {
  readonly kind: 'indexeddb' | 'memory';
  transaction<T>(
    stores: readonly DearStoreName[],
    mode: 'readonly' | 'readwrite',
    work: (tx: DearTransaction) => Promise<T> | T
  ): Promise<T>;
  close(): void;
}

const KEY_PATHS: Record<DearStoreName, string> = {
  gisLayers: 'id',
  landslides: 'id',
  savedRoutes: 'id',
  scenarioEdits: 'datasetVersion',
  fieldReports: 'id',
  mediaBlobs: 'id',
  outbox: 'id',
  localOps: 'key',
  incidents: 'key',
  migrationState: 'id',
  gisMeta: 'id'
};

function requestPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function createMissingStores(db: IDBDatabase): void {
  for (const storeName of DEAR_STORES) {
    if (!db.objectStoreNames.contains(storeName)) {
      const store = db.createObjectStore(storeName, { keyPath: KEY_PATHS[storeName] });
      if (storeName === 'outbox') {
        store.createIndex('by_idempotency', ['incidentVersion', 'ownerId', 'idempotencyKey'], { unique: true });
      }
    }
  }
}

function openIdbRaw(factory: IDBFactory, name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version === undefined ? factory.open(name) : factory.open(name, version);
    req.onupgradeneeded = () => createMissingStores(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another open tab'));
  });
}

async function openIdb(factory: IDBFactory, name: string, onVersionChange: () => void): Promise<IDBDatabase> {
  let db = await openIdbRaw(factory, name);
  const missing = DEAR_STORES.some((storeName) => !db.objectStoreNames.contains(storeName));
  if (db.version < DEAR_DB_VERSION || missing) {
    const nextVersion = Math.max(DEAR_DB_VERSION, db.version + 1);
    db.close();
    db = await openIdbRaw(factory, name, nextVersion);
  }
  db.onversionchange = () => {
    db.close();
    onVersionChange();
  };
  return db;
}

/** Browser IndexedDB implementation supporting real multi-store atomic transactions. */
export function openDearDatabase(options: { indexedDB?: IDBFactory; name?: string } = {}): DearLocalDatabase {
  const factory = options.indexedDB ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  if (!factory) return createMemoryDearDatabase();
  const dbName = options.name ?? DEAR_DB_NAME;
  let connection: Promise<IDBDatabase> | null = null;
  const resetConnection = () => {
    connection = null;
  };
  const connect = () => {
    if (!connection) {
      connection = openIdb(factory, dbName, resetConnection).catch((err) => {
        connection = null;
        throw err;
      });
    }
    return connection;
  };

  return {
    kind: 'indexeddb',
    async transaction<T>(
      stores: readonly DearStoreName[],
      mode: 'readonly' | 'readwrite',
      work: (tx: DearTransaction) => Promise<T> | T
    ): Promise<T> {
      const db = await connect();
      const idbTx = db.transaction([...stores], mode);
      const done = new Promise<void>((resolve, reject) => {
        idbTx.oncomplete = () => resolve();
        idbTx.onerror = () => reject(idbTx.error ?? new Error('IndexedDB transaction failed'));
        idbTx.onabort = () => reject(idbTx.error ?? new Error('IndexedDB transaction aborted'));
      });
      const wrapper: DearTransaction = {
        store(name) {
          const os = idbTx.objectStore(name);
          return {
            get: <V = unknown>(key: string) => requestPromise<V | undefined>(os.get(key) as IDBRequest<V | undefined>),
            getAll: <V = unknown>() => requestPromise<V[]>(os.getAll() as IDBRequest<V[]>),
            // A synchronous put error must join the same Promise.all as preceding clears.
            // Otherwise their abort errors escape the transaction's error handler.
            put: async (value: Record<string, unknown>) => {
              await requestPromise(os.put(value));
            },
            delete: (key: string) => requestPromise(os.delete(key)) as unknown as Promise<void>,
            clear: () => requestPromise(os.clear()) as unknown as Promise<void>
          };
        }
      };
      try {
        const result = await work(wrapper);
        await done;
        return result;
      } catch (error) {
        try {
          idbTx.abort();
        } catch {
          /* Already finished or aborted. */
        }
        await done.catch(() => undefined);
        throw error;
      }
    },
    close() {
      if (connection) {
        void connection.then((db) => db.close()).catch(() => undefined);
        connection = null;
      }
    }
  };
}

function cloneEntry<T>(value: T): T {
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Array.isArray(value) ? ([] as unknown as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = typeof Blob !== 'undefined' && v instanceof Blob ? v : cloneEntry(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Transactional in-memory database implementing the exact same multi-store commit/rollback
 * contract as IndexedDB for deterministic unit tests and fallback environments.
 */
export function createMemoryDearDatabase(
  options: { failOnWrite?: Error | (() => Error | null) } = {}
): DearLocalDatabase {
  const tables = new Map<DearStoreName, Map<string, Record<string, unknown>>>(
    DEAR_STORES.map((name) => [name, new Map()])
  );
  let queue: Promise<void> = Promise.resolve();

  const checkWriteError = () => {
    if (!options.failOnWrite) return;
    const err = typeof options.failOnWrite === 'function' ? options.failOnWrite() : options.failOnWrite;
    if (err) throw err;
  };

  return {
    kind: 'memory',
    async transaction<T>(
      stores: readonly DearStoreName[],
      mode: 'readonly' | 'readwrite',
      work: (tx: DearTransaction) => Promise<T> | T
    ): Promise<T> {
      const run = async () => {
        const staged = new Map<DearStoreName, Map<string, Record<string, unknown>>>();
        for (const name of stores) {
          const source = tables.get(name)!;
          staged.set(
            name,
            mode === 'readwrite' ? new Map([...source.entries()].map(([k, v]) => [k, cloneEntry(v)])) : source
          );
        }
        const tx: DearTransaction = {
          store(name) {
            const bucket = staged.get(name);
            if (!bucket) throw new Error(`Store ${name} not in transaction scope`);
            const keyPath = KEY_PATHS[name];
            return {
              async get<V = unknown>(key: string) {
                const hit = bucket.get(key);
                return hit === undefined ? undefined : (cloneEntry(hit) as V);
              },
              async getAll<V = unknown>() {
                return [...bucket.values()].map((item) => cloneEntry(item) as V);
              },
              async put(value: Record<string, unknown>) {
                if (mode !== 'readwrite') throw new Error('Readonly transaction');
                checkWriteError();
                const key = String(value[keyPath]);
                if (!key) throw new Error(`Missing keyPath ${keyPath} for store ${name}`);
                if (name === 'outbox') {
                  for (const [existingKey, existing] of bucket.entries()) {
                    if (
                      existingKey !== key &&
                      existing.incidentVersion === value.incidentVersion &&
                      existing.ownerId === value.ownerId &&
                      existing.idempotencyKey === value.idempotencyKey
                    ) {
                      throw new Error('ConstraintError: duplicate outbox idempotencyKey');
                    }
                  }
                }
                bucket.set(key, cloneEntry(value));
              },
              async delete(key: string) {
                if (mode !== 'readwrite') throw new Error('Readonly transaction');
                checkWriteError();
                bucket.delete(key);
              },
              async clear() {
                if (mode !== 'readwrite') throw new Error('Readonly transaction');
                checkWriteError();
                bucket.clear();
              }
            };
          }
        };
        const result = await work(tx);
        if (mode === 'readwrite') {
          checkWriteError();
          for (const [name, bucket] of staged) tables.set(name, bucket);
        }
        return result;
      };
      const next = queue.then(run, run);
      queue = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
    close() {
      /* In-memory store needs no handle teardown. */
    }
  };
}

let defaultDb: DearLocalDatabase | null = null;
export function getDefaultDearDatabase(): DearLocalDatabase {
  if (!defaultDb) defaultDb = openDearDatabase();
  return defaultDb;
}
