import type { FieldDataset } from '../landslides/fieldDataset';
import {
  loadGisBootstrap,
  gisValueKey,
  publishedGisKey,
  readPublishedGisAsync,
  subscribeGisSync,
  writePublishedRecordsAsync,
  type GisBootstrap
} from './publishedGis';
import { landslideAreaKey, landslideAreaOf, revisedLandslideBoundary } from '../../domain/landslides/landslideAreas';
import { validateGeometryBudget } from '../../geo/vector/geometryBudget';
import { importGeometryFiles } from './importGeometryFiles';
import { useEffect, useRef, useState } from 'react';
import { GeometryError, isPolygon, type GeometryRecord, type VectorGeometry } from '../../geo/vector/types';
import { validateGeometry } from '../../geo/vector/validateGeometry';
import { parseSpatialInput } from './parseSpatialInput';
import {
  addGeometryRecords,
  createGeometryRecords,
  createGisReadCoordinator,
  validateGeometryStorageBudget,
  type GisReadCoordinator,
  type ImportRole
} from './geometrySession';
import { geometryHistory } from './geometryEditing';

import { annotateRecord, type FieldObservation } from '../observations/model';

import { removeWithFieldAreas, fieldAreaOf } from '../observations/fieldAreas';
import { useRepositories } from '../../repositories/RepositoryContext';

export function useGeometrySession(
  options: {
    draft?: boolean;
    initialRecords?: GeometryRecord[];
    initialSelectedId?: string | null;
    prepared?: FieldDataset;
    /** Records loaded before mounting, so no decision is made from an empty workspace. */
    bootstrap?: GisBootstrap;
  } = {}
) {
  const { connection, gis } = useRepositories();
  const isApi = connection.mode === 'api';
  const [initial] = useState(() => options.initialRecords ?? options.bootstrap?.records ?? []);
  const [ready, setReady] = useState(Boolean(options.draft || options.bootstrap));
  const synced = useRef(initial);
  const pending = useRef(0);
  const syncCoordinator = useRef<GisReadCoordinator | null>(null);
  const write = (next: GeometryRecord[]) => {
    validateGeometryStorageBudget(next);
    if (options.draft) return;
    const base = synced.current;
    synced.current = next;
    pending.current++;
    syncCoordinator.current?.invalidate();
    const savePromise = isApi
      ? gis
        ? gis.saveRecords(next, base)
        : Promise.reject(new GeometryError('storage'))
      : writePublishedRecordsAsync(next, base);
    void savePromise
      .then((committed) => {
        if (!alive.current || synced.current !== next) return;
        syncCoordinator.current?.invalidate();
        synced.current = committed;
        if (gisValueKey(committed) !== gisValueKey(latest.current)) {
          latest.current = committed;
          setRecords(committed);
          setSelectedId((id) => (committed.some((record) => record.id === id) ? id : null));
          setHistoryVersion((value) => value + 1);
        }
      })
      .catch(async () => {
        if (!alive.current) return;
        setError(new GeometryError('storage'));
        // Show what is really stored; an unsaved change must not look saved until the next reload.
        if (synced.current !== next) return;
        const stored = isApi
          ? gis
            ? await gis.read().catch(() => null)
            : null
          : await readPublishedGisAsync().catch(() => null);
        if (!stored || !alive.current || synced.current !== next) return;
        synced.current = stored.records;
        latest.current = stored.records;
        past.current = [];
        future.current = [];
        setRecords(stored.records);
        setSelectedId((id) => (stored.records.some((record) => record.id === id) ? id : null));
        setHistoryVersion((value) => value + 1);
      })
      .finally(() => {
        pending.current--;
      });
  };
  const [records, setRecords] = useState(initial);
  const [error, setError] = useState<unknown>(() => (options.bootstrap?.failed ? new GeometryError('storage') : null));
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(() => options.initialSelectedId ?? null);
  const [viewRequest, setViewRequest] = useState({
    version: initial.length ? 1 : 0,
    id: options.initialSelectedId ?? (null as string | null)
  });
  const latest = useRef(records);
  latest.current = records;
  const past = useRef<GeometryRecord[][]>([]),
    future = useRef<GeometryRecord[][]>([]);
  const [, setHistoryVersion] = useState(0);
  const commit = (proposed: GeometryRecord[]) => {
    const next = proposed;

    if (next === latest.current) return;
    past.current = [...past.current, latest.current].slice(-25);
    future.current = [];
    latest.current = next;
    setRecords(next);
    setHistoryVersion((value) => value + 1);
  };
  const store = (next: GeometryRecord[]): boolean => {
    try {
      validateGeometryStorageBudget(next);
      write(next);
      setError(null);
      return true;
    } catch {
      setError(new GeometryError('storage'));
      return false;
    }
  };
  const persist = (next: GeometryRecord[]): boolean => {
    if (!store(next)) return false;
    commit(next);
    return true;
  };
  const travel = (action: 'undo' | 'redo') => {
    const next = geometryHistory(past.current, latest.current, future.current, action);
    if (!store(next.present)) return;
    const present = next.present;

    past.current = next.past;
    future.current = next.future;
    latest.current = present;
    setRecords(present);
    setSelectedId((id) => (next.present.some((record) => record.id === id) ? id : null));
    setError(null);
    setHistoryVersion((value) => value + 1);
  };
  // Ensure legacy GIS data is staged into IndexedDB and re-sync when another tab commits.
  useEffect(() => {
    if (options.draft) return;
    let active = true;
    const coordinator = createGisReadCoordinator();
    syncCoordinator.current = coordinator;
    const applySnapshot = (nextRecords: GeometryRecord[]) => {
      if (!active || pending.current) return;
      if (gisValueKey(nextRecords) === gisValueKey(latest.current)) return;
      synced.current = nextRecords;
      latest.current = nextRecords;

      // An undo snapshot predating another tab's report must never erase that report.
      past.current = [];
      future.current = [];
      setRecords(nextRecords);
      setSelectedId((id) => (nextRecords.some((record) => record.id === id) ? id : null));
      setHistoryVersion((value) => value + 1);
    };
    const reload = () => {
      if (isApi) {
        if (!gis) {
          if (active) setError(new GeometryError('storage'));
          return;
        }
        void coordinator.run((signal) => gis.read(signal), {
          onSuccess: (snapshot) => {
            applySnapshot(snapshot.records);
            setError(null);
          },
          onError: () => {
            if (active) setError(new GeometryError('storage'));
          },
          onSettled: () => {
            if (active) setReady(true);
          }
        });
        return;
      }
      void coordinator.run(() => readPublishedGisAsync(), {
        onSuccess: (snapshot) => {
          applySnapshot(snapshot.records);
          setError(null);
        },
        onError: () => {
          if (active) setError(new GeometryError('storage'));
        },
        onSettled: () => {
          if (active) setReady(true);
        }
      });
    };
    if (isApi) {
      if (!gis) {
        setError(new GeometryError('storage'));
        setReady(true);
        return () => {
          active = false;
          coordinator.dispose();
          if (syncCoordinator.current === coordinator) syncCoordinator.current = null;
        };
      }
      void coordinator.run((signal) => gis.read(signal), {
        onSuccess: (snapshot) => {
          applySnapshot(snapshot.records);
          setError(null);
        },
        onError: () => {
          if (active) setError(new GeometryError('storage'));
        },
        onSettled: () => {
          if (active) setReady(true);
        }
      });
      const unsubscribeApi = gis.subscribe(reload);
      return () => {
        active = false;
        unsubscribeApi();
        coordinator.dispose();
        if (syncCoordinator.current === coordinator) syncCoordinator.current = null;
      };
    }
    void coordinator.run(() => loadGisBootstrap(options.prepared), {
      onSuccess: (loaded) => {
        applySnapshot(loaded.records);
        if (loaded.failed) setError(new GeometryError('storage'));
      },
      onSettled: () => {
        if (active) setReady(true);
      }
    });
    const sync = (event: StorageEvent) => {
      if (event.key === publishedGisKey) reload();
    };
    const unsubscribeBroadcast = subscribeGisSync(reload);
    window.addEventListener('storage', sync);
    return () => {
      active = false;
      unsubscribeBroadcast();
      window.removeEventListener('storage', sync);
      coordinator.dispose();
      if (syncCoordinator.current === coordinator) syncCoordinator.current = null;
    };
  }, [options.draft, options.prepared, isApi, gis]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const fit = (id: string | null = null) => setViewRequest((previous) => ({ version: previous.version + 1, id }));
  const add = (additions: GeometryRecord[]) => {
    const combined = addGeometryRecords(latest.current, additions);
    write(combined);
    commit(combined);
    setSelectedId(additions[0]?.id ?? null);
    setError(null);
    fit();
  };
  /** Commits first and shows the result after; rejects when nothing was stored. */
  const writePersisted = async (base: GeometryRecord[], next: GeometryRecord[]) => {
    validateGeometryStorageBudget(next);
    pending.current++;
    syncCoordinator.current?.invalidate();
    try {
      const committed = isApi
        ? gis
          ? await gis.saveRecords(next, base)
          : (() => {
              throw new GeometryError('storage');
            })()
        : await writePublishedRecordsAsync(next, base);
      if (!alive.current) return false;
      syncCoordinator.current?.invalidate();
      synced.current = committed;
      commit(committed);
      return true;
    } finally {
      pending.current--;
    }
  };
  // Reports may only be acknowledged after their IndexedDB transaction commits.
  const addPersisted = async (additions: GeometryRecord[]) => {
    const base = latest.current;
    if (!(await writePersisted(base, addGeometryRecords(base, additions)))) return;
    setSelectedId(additions[0]?.id ?? null);
    setError(null);
    fit();
  };
  const importText = (text: string, role: ImportRole) => {
    try {
      const parsed = parseSpatialInput(text);
      add(createGeometryRecords(parsed, parsed.format === 'coordinate' ? 'WGS84' : parsed.format, role));
      return true;
    } catch (reason) {
      setError(reason);
      return false;
    }
  };
  const importFiles = async (files: File[], role: ImportRole) => {
    setBusy(true);
    setError(null);
    try {
      const additions = await importGeometryFiles(files, role);
      if (alive.current) {
        add(additions);
        return true;
      }
      return false;
    } catch (reason) {
      if (alive.current) setError(reason);
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const select = (id: string) => {
    setSelectedId(id);
  };
  const update = (id: string, patch: Partial<Pick<GeometryRecord, 'name' | 'visible' | 'role'>>) => {
    const previous = latest.current;
    const target = previous.find((record) => record.id === id);
    if (
      !target ||
      ((fieldAreaOf(target) || landslideAreaOf(target)) && patch.role && patch.role !== 'reference') ||
      (patch.role && patch.role !== 'reference' && !isPolygon(target.feature.geometry))
    )
      return false;
    return persist(
      previous.map((record) => {
        if (record.id === id) return { ...record, ...patch };
        return patch.role === 'aoi' && record.role === 'aoi' ? { ...record, role: 'reference' as const } : record;
      })
    );
  };
  const replaceGeometry = (id: string, raw: VectorGeometry, show = false) => {
    const geometry = validateGeometry(raw);
    const next = latest.current.map((record) =>
      record.id === id
        ? {
            ...record,
            visible: show || record.visible,
            feature: {
              ...record.feature,
              geometry,
              properties: {
                ...record.feature.properties,
                ...(landslideAreaOf(record)
                  ? { [landslideAreaKey]: revisedLandslideBoundary(landslideAreaOf(record)!, new Date().toISOString()) }
                  : {}),
                editedAt: new Date().toISOString(),
                editMethod: geometry.type === 'Point' ? 'manual-coordinates-v1' : 'manual-vertices-v1'
              }
            }
          }
        : record
    );
    validateGeometryBudget(next.map((record) => record.feature.geometry));
    validateGeometryStorageBudget(next);
    return persist(next);
  };
  const remove = (id: string) => {
    if (!persist(removeWithFieldAreas(latest.current, id))) return false;
    if (selectedId === id) setSelectedId(null);
    return true;
  };
  const annotated = (id: string, observation: FieldObservation, properties: Record<string, unknown>) => {
    const target = latest.current.find((record) => record.id === id);
    if (!target) return null;
    const edited = annotateRecord(
      {
        ...target,
        feature: {
          ...target.feature,
          properties: { ...target.feature.properties, ...properties }
        }
      },
      observation
    );
    return latest.current.map((record) => (record.id === id ? edited : record));
  };
  /** Report edits outside a draft: true only once the change is stored. */
  const annotatePersisted = async (
    id: string,
    observation: FieldObservation,
    properties: Record<string, unknown> = {}
  ): Promise<boolean> => {
    try {
      const next = annotated(id, observation, properties);
      if (!next) return false;
      await writePersisted(latest.current, next);
      setError(null);
      return true;
    } catch {
      if (alive.current) setError(new GeometryError('storage'));
      return false;
    }
  };
  const removePersisted = async (id: string): Promise<boolean> => {
    try {
      await writePersisted(latest.current, removeWithFieldAreas(latest.current, id));
      if (selectedId === id) setSelectedId(null);
      setError(null);
      return true;
    } catch {
      if (alive.current) setError(new GeometryError('storage'));
      return false;
    }
  };
  const annotate = (id: string, observation: FieldObservation, properties: Record<string, unknown> = {}): boolean => {
    try {
      const next = annotated(id, observation, properties);
      if (!next) return false;
      validateGeometryStorageBudget(next);
      // Fail before changing the map if storage cannot retain the observation and photo previews.
      write(next);
      commit(next);
      setError(null);
      return true;
    } catch {
      setError(new GeometryError('storage'));
      return false;
    }
  };
  const patchProperties = (id: string, properties: Record<string, unknown>) => {
    const base = latest.current;
    if (!base.some((r) => r.id === id)) return null;
    return base.map((r) =>
      r.id === id ? { ...r, feature: { ...r.feature, properties: { ...r.feature.properties, ...properties } } } : r
    );
  };
  const updatePropertiesPersisted = async (id: string, properties: Record<string, unknown>) => {
    const next = patchProperties(id, properties);
    if (!next || options.draft) return false;
    try {
      if (!(await writePersisted(latest.current, next))) return false;
      setError(null);
      return true;
    } catch {
      setError(new GeometryError('storage'));
      return false;
    }
  };
  const updateProperties = (id: string, properties: Record<string, unknown>): boolean => {
    try {
      const next = patchProperties(id, properties);
      if (!next) return false;
      validateGeometryStorageBudget(next);
      write(next);
      commit(next);
      setError(null);
      return true;
    } catch {
      setError(new GeometryError('storage'));
      return false;
    }
  };
  const batch = (ids: string[], action: 'show' | 'hide' | 'delete'): boolean => {
    try {
      const chosen = new Set(ids);
      // Linked extents follow their parent when hidden or removed.
      const affected = latest.current
        .filter((r) => chosen.has(r.id) || chosen.has(fieldAreaOf(r)?.observationId ?? ''))
        .map((r) => r.id);
      const set = new Set(affected);
      const next =
        action === 'delete'
          ? latest.current.filter((r) => !set.has(r.id))
          : latest.current.map((r) => (set.has(r.id) ? { ...r, visible: action === 'show' } : r));
      write(next);
      commit(next);
      if (action === 'delete' && selectedId && set.has(selectedId)) setSelectedId(null);
      setError(null);
      return true;
    } catch {
      setError(new GeometryError('storage'));
      return false;
    }
  };
  const accept = (next: GeometryRecord[], { preserveHistory = false } = {}) => {
    validateGeometryStorageBudget(next);
    if (!options.draft) synced.current = next;
    latest.current = next;
    setRecords(next);
    setSelectedId((id) => (next.some((record) => record.id === id) ? id : null));
    if (!preserveHistory) {
      past.current = [];
      future.current = [];
    }
    setHistoryVersion((v) => v + 1);
    setError(null);
  };
  return {
    accept,
    ready,
    addPersisted,
    annotatePersisted,
    removePersisted,
    draft: !!options.draft,
    batch,
    updateProperties,
    updatePropertiesPersisted,
    annotate,
    records,
    selectedId,
    viewRequest,
    error,
    busy,
    importText,
    importFiles,
    add,
    fit,
    select,
    update,
    replaceGeometry,
    remove,
    setError,
    canUndo: past.current.length > 0,
    canRedo: future.current.length > 0,
    undo: () => travel('undo'),
    redo: () => travel('redo')
  };
}
