import type { FieldDataset } from '../landslides/fieldDataset';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UploadMode } from '../../components/ModelUploadPanel';
import type { IncidentPacket } from '../../data/incidentPacket';
import type { ScenarioManifest } from '../../data/scenarioManifest';
import { createGeographicPlacements } from '../../terrain/geographic';
import { buildTerrain3D, loadModelFiles, releaseModels } from '../../terrain/modelRuntime';
import type { LoadedModel, MapTerrain, TerrainData } from '../../types/terrain';
import { loadWorkspaceDataset } from '../incident/loadWorkspaceDataset';
import { DataRequestError } from '../../shared/http/readResponse';

type Props = {
  mapMode: '2d' | '3d';
  on3DUnavailable: () => void;
  apiBaseUrl?: string;
  manifestUrl?: string;
  authHeaders?: HeadersInit;
  getAuthHeaders?: () => HeadersInit | undefined;
};
const preparedDisplayExaggeration = 1.15;
export type LoadFailure = { message: string; status?: number };
const loadFailure = (reason: unknown): LoadFailure => ({
  message: reason instanceof Error ? reason.message : String(reason),
  status: reason instanceof DataRequestError ? reason.status : undefined
});

/** Owns dataset loading and model resources. It does not choose panels or map tools. */
export function useTerrainWorkspace({
  mapMode,
  on3DUnavailable,
  apiBaseUrl,
  manifestUrl,
  authHeaders,
  getAuthHeaders
}: Props) {
  const [fieldDataset, setFieldDataset] = useState<FieldDataset>();
  const [packet, setPacket] = useState<IncidentPacket | null>(null);
  const [manifest, setManifest] = useState<ScenarioManifest | null>(null);
  /** The prepared grids, main terrain first. They arrive after the map is usable. */
  const [grids, setGrids] = useState<TerrainData[] | 'loading' | 'failed'>('loading');
  const [gridFailure, setGridFailure] = useState<LoadFailure | null>(null);
  const requestGrids = useRef<() => void>(() => undefined);
  const [defaultTerrain, setDefaultTerrain] = useState<MapTerrain | null>(null);
  const [snapshotReady, setSnapshotReady] = useState(false);
  const [startupFailure, setStartupFailure] = useState<LoadFailure | null>(null);
  const startupError = startupFailure !== null;
  const [attempt, setAttempt] = useState(0);
  const [offline, setOffline] = useState(false);
  const [localMap, setLocalMap] = useState(false);
  const [models, setModels] = useState<LoadedModel[]>([]);
  const [mode, setMode] = useState<UploadMode>('single');
  const [geographicMerge, setGeographicMerge] = useState(true);
  const [fileNames, setFileNames] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading3D, setLoading3D] = useState(false);
  const preparedTerrain = useRef<MapTerrain | null>(null);
  const modelsRef = useRef<LoadedModel[]>([]);
  const importGeneration = useRef(0);
  const mounted = useRef(true);

  const replaceModels = useCallback((next: LoadedModel[]) => {
    const previous = modelsRef.current;
    modelsRef.current = next;
    setModels(next);
    releaseModels(previous);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      importGeneration.current++;
      releaseModels(modelsRef.current);
    };
  }, []);

  const authHeadersRef = useRef<(() => HeadersInit | undefined) | undefined>(getAuthHeaders);
  authHeadersRef.current = getAuthHeaders;
  const staticAuthHeadersRef = useRef<HeadersInit | undefined>(authHeaders);
  staticAuthHeadersRef.current = authHeaders;
  useEffect(() => {
    const controller = new AbortController();
    importGeneration.current++;
    setBusy(true);
    setStartupFailure(null);
    setSnapshotReady(false);
    setGrids('loading');
    setGridFailure(null);
    const effectiveApiBase = apiBaseUrl ?? import.meta.env.VITE_DEAR_API_BASE;
    const effectiveHeaders = authHeadersRef.current?.() ?? staticAuthHeadersRef.current;
    void loadWorkspaceDataset(controller.signal, effectiveApiBase, effectiveHeaders, manifestUrl)
      .then((dataset) => {
        if (controller.signal.aborted) return;
        preparedTerrain.current = dataset.terrain;
        setLocalMap(dataset.localMap);
        setFieldDataset(dataset.fieldDataset);
        setPacket(dataset.packet);
        setManifest(dataset.manifest);
        setDefaultTerrain(dataset.terrain);
        setOffline(dataset.offline || new URLSearchParams(location.search).get('offline') === '1');
        setSnapshotReady(true);
        requestGrids.current = () => {
          setGrids('loading');
          setGridFailure(null);
          dataset.loadGrids().then(
            (loaded) => {
              if (controller.signal.aborted) return;
              preparedTerrain.current = loaded[0];
              setGrids(loaded);
              // An uploaded model may have replaced the prepared terrain meanwhile.
              setDefaultTerrain((shown) => shown && loaded[0]);
            },
            (reason) => {
              if (controller.signal.aborted) return;
              console.warn('Elevation grids unavailable', reason);
              setGrids('failed');
              setGridFailure(loadFailure(reason));
            }
          );
        };
        requestGrids.current();
      })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          console.warn('Workspace dataset unavailable', reason);
          setStartupFailure(loadFailure(reason));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [attempt, apiBaseUrl, manifestUrl]);

  useEffect(() => {
    if (mapMode !== '3d' || models.length || !defaultTerrain || !manifest) return;
    if (grids === 'failed') {
      on3DUnavailable();
      return;
    }
    setLoading3D(true);
    if (grids === 'loading') return () => setLoading3D(false);
    const controller = new AbortController();
    const assets = [manifest.terrain, ...(manifest.terrainContext ?? [])];
    const surfaces = grids.map((data, index) => buildTerrain3D(data, assets[index].image?.url, controller.signal));
    void Promise.allSettled(surfaces)
      .then((results) => {
        if (results.some((result) => result.status === 'rejected')) {
          releaseModels(
            results.flatMap((result, index) =>
              result.status === 'fulfilled'
                ? [{ id: String(index), name: 'terrain', ...result.value, objectUrls: [] }]
                : []
            )
          );
          throw new Error('Terrain coverage unavailable');
        }
        const terrains = results.map(
          (result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof buildTerrain3D>>>).value
        );
        const loaded: LoadedModel[] = terrains.map((terrain, index) => ({
          id: `${manifest.datasetVersion}:${index}`,
          name: assets[index].glb.url.split('/').pop()!,
          ...terrain,
          objectUrls: []
        }));
        try {
          createGeographicPlacements(loaded);
        } catch (reason) {
          releaseModels(loaded);
          throw reason;
        }
        if (controller.signal.aborted) releaseModels(loaded);
        else replaceModels(loaded);
      })
      .catch(() => {
        if (!controller.signal.aborted) on3DUnavailable();
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading3D(false);
      });
    return () => {
      controller.abort();
      setLoading3D(false);
    };
  }, [mapMode, models.length, defaultTerrain, grids, manifest, replaceModels, on3DUnavailable]);

  const clear = useCallback(() => {
    importGeneration.current++;
    replaceModels([]);
    setDefaultTerrain(preparedTerrain.current);
    setFileNames([]);
    setError(null);
    setBusy(false);
  }, [replaceModels]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const retryGrids = useCallback(() => requestGrids.current(), []);
  const reload = useCallback(() => {
    clear();
    retry();
  }, [clear, retry]);

  const upload = useCallback(
    async (files: File[]): Promise<boolean> => {
      if (!files.length) return false;
      const generation = ++importGeneration.current;
      setBusy(true);
      setError(null);
      try {
        const result = await loadModelFiles(files, mode);
        if (!mounted.current || generation !== importGeneration.current) {
          releaseModels(result.models);
          return false;
        }
        try {
          if (mode === 'merge' && geographicMerge) createGeographicPlacements(result.models);
        } catch (reason) {
          releaseModels(result.models);
          throw reason;
        }
        replaceModels(result.models);
        setDefaultTerrain(null);
        setFileNames(result.names);
        return true;
      } catch (reason) {
        if (mounted.current && generation === importGeneration.current)
          setError(reason instanceof Error ? reason.message : String(reason));
        return false;
      } finally {
        if (mounted.current && generation === importGeneration.current) setBusy(false);
      }
    },
    [mode, geographicMerge, replaceModels]
  );

  const changeGeographicMerge = useCallback(
    (enabled: boolean) => {
      if (enabled && models.length) {
        try {
          createGeographicPlacements(models);
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
          return;
        }
      }
      setError(null);
      setGeographicMerge(enabled);
    },
    [models]
  );

  const changeMode = useCallback(
    (next: UploadMode) => {
      if (next === 'merge' && geographicMerge && models.length) {
        try {
          createGeographicPlacements(models);
        } catch (reason) {
          setGeographicMerge(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      } else setError(null);
      setMode(next);
    },
    [geographicMerge, models]
  );

  const placements = useMemo(() => {
    const prepared = Boolean(manifest) && models.every((model) => model.id.startsWith(manifest!.datasetVersion + ':'));
    if (!models.length || (!prepared && (mode !== 'merge' || !geographicMerge))) return undefined;
    try {
      return createGeographicPlacements(models, 0, prepared ? preparedDisplayExaggeration : undefined);
    } catch {
      return undefined;
    }
  }, [mode, geographicMerge, models, manifest]);

  const contextTerrain = useMemo(() => (Array.isArray(grids) ? grids.slice(1) : []), [grids]);

  return {
    packet,
    manifest,
    fieldDataset,
    defaultTerrain,
    contextTerrain,
    snapshotReady,
    startupError,
    startupFailure,
    gridFailure,
    offline,
    localMap,
    models,
    mode,
    geographicMerge,
    fileNames,
    busy,
    error,
    loading3D,
    placements,
    retry,
    retryGrids,
    reload,
    clear,
    upload,
    changeMode,
    changeGeographicMerge
  };
}
