import * as THREE from 'three';
import { MapControls as ThreeMapControls } from 'three/examples/jsm/controls/MapControls.js';
import { sceneToProjected } from '../../terrain/coordinate';
import {
  createFlyoverController,
  type FlyoverController,
  type FlyoverState
} from '../../terrain/flyover/flyoverController';
import type { GeographicPlacement } from '../../terrain/geographic';
import { renderOnDemand } from '../../terrain/renderOnDemand';
import { createTerrainLod } from '../../terrain/terrainLod';
import { viewImageryTiles } from '../../terrain/viewImagery';
import type { LoadedModel, TerrainMetadata, TerrainPoint } from '../../types/terrain';
import { declutterSymbols, imagerySource, preparedToneAssetId, type ViewControls } from '../core';
import { createTerrainCamera } from './TerrainCamera';
import {
  createTerrainLayers,
  type AnalysisDrapeRasters,
  type TerrainLayerAdapters,
  type TerrainLayersCallbacks,
  type TerrainLayersState,
  type TerrainOverlaySetOptions
} from './TerrainLayers';
import { createTerrainPicking } from './TerrainPicking';
import { convertToLambertMaterials, disposeTerrainResources, mountTerrainModels } from './TerrainResources';

export type FlyoverInputParam = Parameters<FlyoverController['setInput']>[0];

export interface TerrainEngineCallbacks extends TerrainLayersCallbacks {
  onUnavailable?: () => void;
  onViewReady?: () => void;
  onOrbitChange?: (enabled: boolean) => void;
  onPointPick?: (latitude: number, longitude: number, roadId?: string) => void;
  onSelectContextArea?: (id: string) => void;
  onPick?: (point: TerrainPoint, metadata: TerrainMetadata) => void;
  onFlyoverState?: (state: FlyoverState) => void;
  onViewControlsChange?: (controls: ViewControls | null) => void;
}

export interface TerrainEngineState<TFeed = unknown, THousehold = unknown> extends TerrainLayersState<
  TFeed,
  THousehold
> {
  flyover?: FlyoverInputParam;
}

export interface TerrainEngineOptions<TFeed = unknown, THousehold = unknown> {
  host: HTMLDivElement;
  models: LoadedModel[];
  geographicPlacements?: GeographicPlacement[];
  getState: () => TerrainEngineState<TFeed, THousehold>;
  adapters: TerrainLayerAdapters<TFeed, THousehold>;
  callbacks: TerrainEngineCallbacks | (() => TerrainEngineCallbacks);
  createRenderer?: () => THREE.WebGLRenderer;
}

export interface TerrainEngineHandle {
  readonly datasetVersion: string | undefined;
  updateScenario(): void;
  setMode(mode: '2d' | '3d'): void;
  updateSurface(): void;
  updateDevices(): void;
  updateHouseholds(): void;
  updateCoverage(): void;
  setTerrainOverlays(options: TerrainOverlaySetOptions): void;
  setAnalysisImagery(rasters: AnalysisDrapeRasters, opacity: number): void;
  setFlyoverInput(input: FlyoverInputParam): void;
  invalidate(): void;
  isDisposed(): boolean;
  dispose(): void;
}

/**
 * Pure TypeScript 3D terrain engine extracted from TerrainViewer.tsx.
 * Owns WebGLRenderer lifecycle, BVH/LOD models, camera controls, depth-tested picking,
 * scene layers synced to MapScene.datasetVersion, flyover playback, and complete GPU disposal.
 */
export function createTerrainEngine<TFeed = unknown, THousehold = unknown>(
  options: TerrainEngineOptions<TFeed, THousehold>
): TerrainEngineHandle | null {
  const { host, models, geographicPlacements, getState, adapters } = options;
  const resolveCallbacks =
    typeof options.callbacks === 'function' ? options.callbacks : () => options.callbacks as TerrainEngineCallbacks;

  let renderer: THREE.WebGLRenderer;
  try {
    renderer =
      options.createRenderer?.() ??
      new THREE.WebGLRenderer({
        antialias: true,
        logarithmicDepthBuffer: true,
        powerPreference: 'high-performance'
      });
  } catch (error) {
    const onUnavailable = resolveCallbacks().onUnavailable;
    if (!onUnavailable) throw error;
    onUnavailable();
    return null;
  }

  let disposed = false;
  let invalidate = () => {};
  let forceRender = false;
  const invalidateImmediate = () => {
    forceRender = true;
    invalidate();
  };

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(getState().theme === 'dark' ? '#151c1a' : '#e6e8df');

  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1_000_000);
  camera.aspect = Math.max(host.clientWidth, 1) / Math.max(host.clientHeight, 1);

  const onContextLost = (event: Event): void => {
    event.preventDefault();
    resolveCallbacks().onUnavailable?.();
  };
  renderer.domElement.addEventListener('webglcontextlost', onContextLost);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setSize(host.clientWidth, host.clientHeight, false);
  renderer.domElement.className = 'terrain-canvas';
  host.appendChild(renderer.domElement);

  const controls = new ThreeMapControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.28;
  controls.zoomToCursor = true;
  controls.panSpeed = 1;
  controls.rotateSpeed = 0.7;
  controls.zoomSpeed = 0.85;
  controls.autoRotateSpeed = 0.4;
  controls.target.set(0, 0, 0);

  let markerLayoutDirty = true;
  let interacting = false;
  let lastLayout = -Infinity;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let flyoverActive = false;
  let gesture = false;
  let cameraInitialized = false;
  let currentViewControls: ViewControls | null = null;

  const entries = mountTerrainModels(scene, models, geographicPlacements);
  const terrainLod = createTerrainLod(entries, () => invalidate());
  const maxAnisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
  const { sourceMaterials, originalMaterials } = convertToLambertMaterials(entries, preparedToneAssetId, maxAnisotropy);

  const layers = createTerrainLayers({
    host,
    scene,
    camera,
    renderer,
    entries,
    hasGeographicPlacements: Boolean(geographicPlacements),
    originalMaterials,
    getState: () => {
      const state = getState();
      return {
        ...state,
        flyoverRetainContext: Boolean(state.flyover?.retainContext),
        flyoverContext: Boolean(state.flyover?.context)
      };
    },
    adapters,
    callbacks: () => ({
      ...resolveCallbacks(),
      onRefreshReliefReady: () => resolveCallbacks().onViewReady?.()
    }),
    onMarkLayoutDirty: () => {
      markerLayoutDirty = true;
    },
    onInvalidate: () => invalidate(),
    onInvalidateImmediate: invalidateImmediate,
    onScheduleViewImagery: () => layers.scheduleImagery(flyoverActive, interacting),
    onGetCameraTarget: () => controls.target
  });

  const reportGroundPixel = () => {
    const viewHeight = 2 * camera.position.distanceTo(controls.target) * Math.tan((camera.fov * Math.PI) / 360);
    layers.setGroundPixel(viewHeight / (host.clientHeight * renderer.getPixelRatio() || 1));
  };

  const finishInteraction = () => {
    clearTimeout(settleTimer);
    if (!interacting) return;
    interacting = false;
    layers.setMoving(false);
    markerLayoutDirty = true;
    layers.scheduleImagery(flyoverActive, interacting);
    reportGroundPixel();
    invalidate();
  };

  const trackInteraction = () => {
    if (flyoverActive || getState().measureMode) return;
    if (!interacting) layers.setMoving(true);
    interacting = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(finishInteraction, 180);
    invalidate();
  };

  const startGesture = () => {
    gesture = true;
  };
  const endGesture = () => {
    gesture = false;
  };
  controls.addEventListener('start', startGesture);
  controls.addEventListener('end', endGesture);

  const onControlsChange = (): void => {
    markerLayoutDirty = true;
    invalidate();
    if (gesture || interacting) trackInteraction();
    else layers.scheduleImagery(flyoverActive, interacting);
    reportGroundPixel();
    host.parentElement?.style.setProperty(
      '--map-bearing',
      `${THREE.MathUtils.radToDeg(controls.getAzimuthalAngle())}deg`
    );
  };
  controls.addEventListener('change', onControlsChange);

  const primary = entries[0];
  const initialState = getState();
  const overviewPoints =
    primary?.model.metadata && primary.model.grid && initialState.scenarioProps
      ? adapters.responseOverviewPoints(
          initialState.scenarioProps,
          initialState.gisRecords ?? [],
          primary.model.metadata
        )
      : [];

  const cameraController = createTerrainCamera({
    camera,
    controls,
    host,
    entries,
    overviewPoints,
    reducedMotion,
    getMapMode: () => getState().mapMode,
    isMeasureMode: () => getState().measureMode,
    onOrbitChange: (enabled) => resolveCallbacks().onOrbitChange?.(enabled),
    onMarkLayoutDirty: () => {
      markerLayoutDirty = true;
    },
    onInvalidate: () => invalidate(),
    projectedWorld: layers.projectedWorld
  });

  const rebuildScenario = () => {
    layers.rebuildScenarioOverlays({
      cameraInitialized,
      flyoverActive,
      canExpandGroup: (points) => {
        const pose = cameraController.framePose(points);
        return (
          Boolean(pose) && pose!.position.distanceTo(pose!.target) < camera.position.distanceTo(controls.target) * 0.87
        );
      },
      getViewControls: () => currentViewControls
    });
  };

  rebuildScenario();
  cameraController.setInitialCamera(getState().mapMode);
  cameraInitialized = true;

  const viewApi = cameraController.createViewControls({
    onRetryBasemap: () => layers.retryBasemap()
  });
  currentViewControls = viewApi;

  const flyoverController = createFlyoverController({
    host,
    renderer,
    scene,
    camera,
    terrainMeshes: entries.flatMap((entry) => entry.meshes),
    surfaceWorld: layers.projectedWorld,
    groundAt: layers.groundAt,
    setDrape: (image) => {
      if (image) layers.analysisDrape.setCanvas(image.canvas, image.bounds, 0.24, image.opacity);
      else {
        const analysis = getState().analysisImagery;
        void layers.analysisDrape.set(analysis?.rasters ?? [], analysis?.opacity ?? 1);
      }
    },
    ready: async () => {
      const state = getState();
      const route = state.flyover?.route;
      if (layers.frame && route?.length && state.surfaceLayers?.context !== false) {
        const points = route.flatMap((p) => [
          { x: p.x - 2200, y: p.y - 2200 },
          { x: p.x + 2200, y: p.y + 2200 }
        ]);
        const axis = Math.min(32, Math.floor(renderer.capabilities.maxTextureSize / 256));
        const focus = [route[0], ...(state.flyover?.stops.map((stop) => stop.projected) ?? []), route.at(-1)!];
        const pageAxis = window.matchMedia('(pointer: coarse)').matches ? Math.min(8, axis) : Math.min(12, axis);
        const windows = focus.map((p) =>
          viewImageryTiles(
            layers.frame!,
            [
              { x: p.x - 1200, y: p.y - 1200 },
              { x: p.x + 1200, y: p.y + 1200 }
            ],
            imagerySource.maxNativeZoom,
            pageAxis * pageAxis,
            pageAxis
          )
        );
        await Promise.all([
          layers.reliefSettled,
          layers.viewImagery?.prepare(
            viewImageryTiles(layers.frame, points, imagerySource.maxNativeZoom, 384, axis),
            windows,
            true
          )
        ]);
      } else {
        await layers.reliefSettled;
      }
    },
    readyForExport: async () => {
      await layers.viewImagery?.waitForFilmDetails();
    },
    cancelPreparation: () => layers.viewImagery?.release(),
    onFrame: (target, areaId) => {
      layers.setActiveContextArea(areaId ?? null);
      if (primary?.model.metadata) {
        const point = sceneToProjected(primary.model.metadata, primary.group.worldToLocal(target.clone())).projected;
        layers.viewImagery?.filmAt(point, primary.model.metadata);
      }
    },
    onResolution: (width, height) => layers.setResolution(width, height),
    maxTextureSize: renderer.capabilities.maxTextureSize,
    enter: () => {
      cameraController.interruptTransition();
      cameraController.stopOrbit();
      flyoverActive = true;
      controls.enabled = false;
      finishInteraction();
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      const flyover = getState().flyover;
      layers.enterFlyover({
        retainContext: Boolean(flyover?.retainContext),
        showContext: Boolean(flyover?.context),
        rebuild: rebuildScenario
      });
      host.classList.add('flyover-active');
      host.closest('.map-area')?.classList.add('flyover-active');
    },
    leave: (target) => {
      flyoverActive = false;
      rebuildScenario();
      host.classList.remove('flyover-active');
      host.closest('.map-area')?.classList.remove('flyover-active');
      controls.target.copy(target);
      controls.enabled = !getState().measureMode;
      controls.update();
      markerLayoutDirty = true;
      layers.viewImagery?.release();
      layers.scheduleImagery(flyoverActive, interacting);
      invalidate();
    },
    render: () =>
      layers.optionalOverlays.render(() =>
        terrainLod.render(camera, renderer.domElement.height, false, () => renderer.render(scene, camera))
      ),
    invalidate: () => invalidate(),
    restoreViewport: () => resize(),
    locale: () => (getState().locale === 'en' ? 'en' : 'vi'),
    onState: (state) => resolveCallbacks().onFlyoverState?.(state)
  });

  flyoverController.setInput(getState().flyover ?? null);
  if (entries.some((entry) => entry.model.metadata && entry.model.grid && entry.meshes.length)) {
    viewApi.flyover = flyoverController.controls;
  }
  resolveCallbacks().onViewControlsChange?.(viewApi);

  const picking = createTerrainPicking({
    domElement: renderer.domElement,
    host,
    camera,
    entries,
    maxDimension: cameraController.maxDimension,
    getScenarioOverlayGroup: () => layers.getScenarioOverlayGroup(),
    getMappedAreaGroup: () => layers.getMappedAreaGroup(),
    getContextAreaGroup: () => layers.getContextAreaGroup(),
    isMeasureMode: () => getState().measureMode,
    isFlyoverActive: () => flyoverActive,
    getPointPick: () => ({ active: getState().pointPickActive, onPick: resolveCallbacks().onPointPick }),
    onSelectOverlayHit: () => resolveCallbacks().onSelectOverlayHit,
    onSelectMappedArea: () => resolveCallbacks().onGisSelect,
    onSelectContextArea: () => resolveCallbacks().onSelectContextArea,
    onPickGround: () => resolveCallbacks().onPick,
    onInterruptTransition: () => cameraController.interruptTransition()
  });

  layers.updateDevices(flyoverActive, () => currentViewControls);
  layers.updateHouseholds();
  layers.updateCoverage();

  const resize = (): void => {
    if (flyoverController.exporting) return;
    const width = Math.max(host.clientWidth, 1);
    const height = Math.max(host.clientHeight, 1);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    layers.setResolution(width, height);
    flyoverController.resize(renderer.domElement.width, renderer.domElement.height);
    markerLayoutDirty = true;
    invalidate();
  };

  const resizeObserver = new ResizeObserver(() => {
    resize();
    layers.scheduleImagery(flyoverActive, interacting);
  });
  resizeObserver.observe(host);

  const mapUiObserver = new MutationObserver((records) => {
    if (records.every((record) => host.contains(record.target))) return;
    markerLayoutDirty = true;
    invalidate();
  });
  const mapArea = host.closest('.map-area');
  const markLayoutDirty = () => {
    markerLayoutDirty = true;
    invalidate();
  };
  mapArea?.addEventListener('dear:map-layout', markLayoutDirty);
  const workspace = mapArea ?? host.parentElement;
  if (workspace) mapUiObserver.observe(workspace, { childList: true, subtree: true });
  resize();

  const declutterHost = mapArea instanceof HTMLElement ? mapArea : host;
  const declutterTimer = window.setInterval(() => declutterSymbols(declutterHost), 1000);
  const gl = renderer.getContext();
  const gl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext ? gl : null;
  let mapFrame: WebGLSync | null = null;
  const releaseMapFrame = () => {
    if (gl2 && mapFrame) gl2.deleteSync(mapFrame);
    mapFrame = null;
  };

  let previousFrame = performance.now();
  const loop = renderOnDemand((time) => {
    const delta = Math.min(0.05, Math.max(0, (time - previousFrame) / 1000));
    previousFrame = time;
    if (flyoverController.exporting) {
      releaseMapFrame();
      return false;
    }
    if (flyoverActive) {
      releaseMapFrame();
      return flyoverController.frame(time);
    }
    if (!forceRender && gl2 && mapFrame) {
      if (gl2.clientWaitSync(mapFrame, 0, 0) === gl2.TIMEOUT_EXPIRED) return true;
      releaseMapFrame();
    }
    forceRender = false;
    layers.syncBreath(performance.now(), reducedMotion.matches);
    layers.updateProfileOverlay();
    const moved = cameraController.step(time, delta);
    const moving = interacting || cameraController.hasTransition() || controls.autoRotate;
    const ratio = moving ? Math.min(window.devicePixelRatio * 0.8, 1) : Math.min(window.devicePixelRatio, 2);
    if (renderer.getPixelRatio() !== ratio) {
      renderer.setPixelRatio(ratio);
      flyoverController.resize(renderer.domElement.width, renderer.domElement.height);
    }
    const draw = () => renderer.render(scene, camera);
    layers.optionalOverlays.render(() => {
      const state = getState();
      if (state.measureMode || state.pointPickActive) draw();
      else terrainLod.render(camera, host.clientHeight, moving, draw);
    });
    releaseMapFrame();
    if (gl2 && !gl2.isContextLost()) {
      mapFrame = gl2.fenceSync(gl2.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (mapFrame) gl2.flush();
    }
    layers.updateFocusMarker(camera, controls.target, flyoverActive, cameraController.moveCamera);
    if (markerLayoutDirty && (!moving || time - lastLayout >= 80)) {
      lastLayout = time;
      layers.updateScreenOverlays(camera, controls.target, controls.getAzimuthalAngle(), declutterHost);
      markerLayoutDirty = false;
      cameraController.publishView();
    }
    return Boolean(cameraController.hasTransition() || moved || controls.autoRotate);
  });
  invalidate = loop.invalidate;

  const warningTimer = window.setInterval(() => {
    if (document.hidden || flyoverActive || flyoverController.exporting) return;
    if (gl2 && mapFrame && gl2.clientWaitSync(mapFrame, 0, 0) === gl2.TIMEOUT_EXPIRED) return;
    if (layers.syncBreath(performance.now(), reducedMotion.matches)) invalidate();
  }, 66);

  const onVisibility = () => {
    if (!document.hidden) {
      markerLayoutDirty = true;
      invalidate();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  const onReducedMotion = () => {
    if (reducedMotion.matches) {
      cameraController.stopOrbit();
      cameraController.finishTransitionImmediately();
    }
    layers.syncBreath(performance.now(), reducedMotion.matches);
    invalidateImmediate();
  };
  reducedMotion.addEventListener('change', onReducedMotion);

  invalidate();
  resolveCallbacks().onViewReady?.();

  return {
    get datasetVersion() {
      return getState().scenarioProps?.datasetVersion;
    },
    updateScenario: rebuildScenario,
    setMode: (mode) => cameraController.setInitialCamera(mode, true),
    updateSurface: () => layers.updateSurface(),
    updateDevices: () => layers.updateDevices(flyoverActive, () => currentViewControls),
    updateHouseholds: () => {
      layers.updateHouseholds();
      invalidate();
    },
    updateCoverage: () => layers.updateCoverage(),
    setTerrainOverlays: (next) => layers.optionalOverlays.setOptions(next),
    setAnalysisImagery: (rasters, opacity) => {
      layers.updateSurface();
      if (!flyoverController.active && !flyoverController.exporting) {
        void layers.analysisDrape.set(rasters, opacity);
      }
    },
    setFlyoverInput: (input) => flyoverController.setInput(input),
    invalidate: () => invalidate(),
    isDisposed: () => disposed,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(settleTimer);
      controls.removeEventListener('start', startGesture);
      controls.removeEventListener('end', endGesture);
      terrainLod.dispose();
      flyoverController.dispose();
      window.clearInterval(declutterTimer);
      window.clearInterval(warningTimer);
      cameraController.stopOrbit();
      loop.dispose();
      releaseMapFrame();
      document.removeEventListener('visibilitychange', onVisibility);
      reducedMotion.removeEventListener('change', onReducedMotion);
      currentViewControls = null;
      resolveCallbacks().onViewControlsChange?.(null);
      resizeObserver.disconnect();
      mapUiObserver.disconnect();
      mapArea?.removeEventListener('dear:map-layout', markLayoutDirty);
      controls.removeEventListener('change', onControlsChange);
      picking.dispose();
      const scenarioOverlayGroup = layers.getScenarioOverlayGroup();
      layers.dispose();
      disposeTerrainResources({
        entries,
        sourceMaterials,
        originalMaterials,
        scenarioOverlayGroup,
        scene
      });
      controls.dispose();
      renderer.dispose();
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.forceContextLoss();
      renderer.domElement.remove();
    }
  };
}
