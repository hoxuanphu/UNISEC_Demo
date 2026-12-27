import * as THREE from 'three';
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { GeometryRecord } from '../../geo/vector/types';
import { createAnalysisDrape } from '../../terrain/analysisImageryDrape';
import { basemapFrame } from '../../terrain/basemapFrame';
import { setBasemapTone } from '../../terrain/basemapTone';
import { applyBreath, applyWarningBreath, breathFactor } from '../../terrain/breath';
import { cameraPoseBesideDock } from '../../terrain/cameraFraming';
import { createContextAreaOverlay } from '../../terrain/contextAreas';
import { projectedToScene, sceneToProjected } from '../../terrain/coordinate';
import { bilinearElevation } from '../../terrain/elevationGrid';
import { hideIllegibleAreas } from '../../terrain/legibleAreas';
import { createLocalTileImagery } from '../../terrain/localTileImagery';
import { createMapReference } from '../../terrain/mapReference';
import type { SurfaceProfile } from '../../terrain/profile';
import { createRegionalBasemap, planBasemapTiles } from '../../terrain/regionalBasemap';
import { createRouteEndpoints, type RouteEndpoint } from '../../terrain/routeEndpoints';
import { createScenarioMarkers } from '../../terrain/scenarioMarkers';
import { buildScenarioOverlays } from '../../terrain/scenarioOverlays';
import { createTerrainImagery } from '../../terrain/terrainImagery';
import { createTerrainOverlays } from '../../terrain/terrainOverlays';
import { terrainReferencePoints } from '../../terrain/terrainReferencePoints';
import { terrainReferenceRoads } from '../../terrain/terrainReferenceRoads';
import { terrainSurfaceElevation } from '../../terrain/terrainSurface';
import { createViewImagery, viewImageryTiles, visibleImageryPoints } from '../../terrain/viewImagery';
import type { Locale, RoadSegment } from '../../types/dear';
import type { TerrainMetadata } from '../../types/terrain';
import {
  applyDrawingOrder,
  basemapTones,
  contextBasemapTone,
  createCoverageCanvas,
  declutterSymbols,
  detailInset,
  detailMaxZoom,
  hasRoutePlaceSymbol,
  imagerySource,
  type BasemapState,
  type MapContextGeometry,
  type MapRescueCoverage,
  type MapScene,
  type OverlayHit,
  type ViewControls
} from '../core';
import {
  disposeObjectGroup,
  type ModelEntry,
  type OriginalSurfaceSnapshot,
  type SurfaceMaterial
} from './TerrainResources';

export type TerrainOverlaySetOptions = Parameters<ReturnType<typeof createTerrainOverlays>['setOptions']>[0];
export type AnalysisDrapeRasters = Parameters<ReturnType<typeof createAnalysisDrape>['set']>[0];
export type ImageryLoadStateValue = Parameters<NonNullable<Parameters<typeof createAnalysisDrape>[4]>>[0];

export interface TerrainLayerAdapters<TFeed = unknown, THousehold = unknown> {
  createTrackingOverlay: (
    host: HTMLElement,
    feed: TFeed,
    locale: Locale,
    project: (point: { x: number; y: number }) => { x: number; y: number; visible: boolean } | null,
    interactive: () => boolean,
    onRoad: (id: string) => void,
    onFocus: (point: { x: number; y: number }) => void,
    onDevice?: (id: string) => void,
    selectedId?: () => string | null
  ) => { update: () => void; dispose: () => void };
  createHouseholdOverlay: (
    host: HTMLElement,
    project: (point: { x: number; y: number }) => { x: number; y: number; visible: boolean } | null,
    onSelect: (id: string) => void
  ) => {
    set: (households: THousehold[], selectedId: string | null, locale: Locale) => void;
    update: () => void;
    dispose: () => void;
  };
  terrainLandslideAreas: (
    records: GeometryRecord[],
    metadata: TerrainMetadata,
    grid: Float32Array,
    roads: RoadSegment[],
    selectedId: string | null,
    resolution: { width: number; height: number },
    datasetVersion?: string,
    fillOpacity?: number
  ) => THREE.Group;
  disposeTerrainAreas: (group: THREE.Group | null) => void;
  terrainAreaLabel: (
    host: HTMLElement,
    record: GeometryRecord,
    metadata: TerrainMetadata,
    grid: Float32Array,
    matrixWorld: THREE.Matrix4,
    locale: Locale
  ) => { update: (camera: THREE.Camera) => void; dispose: () => void } | null;
  responseOverviewPoints: (
    scene: MapScene,
    records: GeometryRecord[],
    metadata: TerrainMetadata
  ) => Array<{ x: number; y: number }>;
}

export interface TerrainLayersState<TFeed = unknown, THousehold = unknown> {
  mapMode: '3d' | '2d';
  theme: 'light' | 'dark';
  locale: Locale;
  measureMode: boolean;
  fillOpacity: number;
  surfaceLayers?: Record<string, boolean>;
  terrainOverlays?: TerrainOverlaySetOptions;
  analysisImagery?: { rasters: AnalysisDrapeRasters; opacity: number; balanceBasemap?: boolean };
  scenarioProps?: MapScene;
  pointPickActive?: boolean;
  deviceFeed?: TFeed | null;
  selectedDeviceId?: string | null;
  households?: THousehold[];
  selectedHouseholdId?: string | null;
  rescueCoverage?: MapRescueCoverage;
  rescueCoverageOnMap?: boolean;
  gisRecords?: GeometryRecord[];
  gisSelectedId?: string | null;
  routeEndpoints?: RouteEndpoint[];
  contextGeometry?: MapContextGeometry;
  selectedContextAreaId?: string | null;
  focusPoint?: { x: number; y: number; z: number } | null;
  profile?: SurfaceProfile | null;
  profileMetadata?: TerrainMetadata;
  flyoverRetainContext?: boolean;
  flyoverContext?: boolean;
}

export interface TerrainLayersCallbacks {
  onBasemapState?: (state: BasemapState) => void;
  onTerrainOverlayStatus?: (kind: 'contours' | 'sar', message: string | null) => void;
  onImageryState: (state: ImageryLoadStateValue) => void;
  onSelectOverlayHit?: (hit: OverlayHit) => void;
  onSelectDevice?: (id: string) => void;
  onSelectHousehold?: (id: string) => void;
  onGisSelect?: (id: string) => void;
  onRefreshReliefReady?: () => void;
}

export interface TerrainLayersController {
  readonly frame: ReturnType<typeof basemapFrame> | null;
  readonly reliefSettled: Promise<void>;
  readonly optionalOverlays: ReturnType<typeof createTerrainOverlays>;
  readonly analysisDrape: ReturnType<typeof createAnalysisDrape>;
  readonly viewImagery: ReturnType<typeof createViewImagery> | null;
  readonly basemap: ReturnType<typeof createRegionalBasemap> | null;
  getScenarioOverlayGroup(): THREE.Group | null;
  getMappedAreaGroup(): THREE.Group | null;
  getContextAreaGroup(): THREE.Group | null;
  setActiveContextArea(areaId: string | null): void;
  projectedWorld(point: { x: number; y: number }): THREE.Vector3 | null;
  groundAt(x: number, z: number): number | undefined;
  setMoving(moving: boolean): void;
  scheduleImagery(flyoverActive: boolean, interacting: boolean): void;
  setGroundPixel(metresPerPixel: number): void;
  retryBasemap(): void;
  updateSurface(): void;
  rebuildScenarioOverlays(options: {
    cameraInitialized: boolean;
    flyoverActive: boolean;
    canExpandGroup: (points: Array<{ x: number; y: number }>) => boolean;
    getViewControls: () => ViewControls | null;
  }): void;
  updateDevices(flyoverActive: boolean, getViewControls: () => ViewControls | null): void;
  updateHouseholds(): void;
  updateCoverage(): void;
  updateProfileOverlay(): void;
  updateFocusMarker(
    camera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    flyoverActive: boolean,
    moveCamera: (position: THREE.Vector3, target: THREE.Vector3, duration?: number) => void
  ): void;
  updateScreenOverlays(
    camera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    azimuthalAngle: number,
    declutterHost: HTMLElement
  ): void;
  syncBreath(now: number, reducedMotion: boolean): boolean;
  setResolution(width: number, height: number): void;
  enterFlyover(options: { retainContext: boolean; showContext: boolean; rebuild: () => void }): void;
  dispose(): void;
}

export function createTerrainLayers<TFeed = unknown, THousehold = unknown>({
  host,
  scene,
  camera,
  renderer,
  entries,
  hasGeographicPlacements,
  originalMaterials,
  getState,
  adapters,
  callbacks,
  onMarkLayoutDirty,
  onInvalidate,
  onInvalidateImmediate,
  onScheduleViewImagery,
  onGetCameraTarget
}: {
  host: HTMLElement;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  entries: ModelEntry[];
  hasGeographicPlacements: boolean;
  originalMaterials: Map<SurfaceMaterial, OriginalSurfaceSnapshot>;
  getState: () => TerrainLayersState<TFeed, THousehold>;
  adapters: TerrainLayerAdapters<TFeed, THousehold>;
  callbacks: () => TerrainLayersCallbacks;
  onMarkLayoutDirty: () => void;
  onInvalidate: () => void;
  onInvalidateImmediate: () => void;
  onScheduleViewImagery: () => void;
  onGetCameraTarget: () => THREE.Vector3;
}): TerrainLayersController {
  // Lambert diffuse divides irradiance by PI; preserve imagery brightness at unit illumination.
  const ambient = new THREE.AmbientLight('#ffffff', Math.PI * 0.54);
  scene.add(ambient);
  const sun = new THREE.DirectionalLight('#ffffff', Math.PI * 0.6);
  sun.position.set(-1, 1.1, 0.65);
  scene.add(sun);

  const mapReference = createMapReference(host);
  const primary = entries[0];
  const located = entries.filter((entry) => entry.model.metadata);
  const frame = primary?.model.metadata
    ? basemapFrame(hasGeographicPlacements ? located.map((entry) => entry.model.metadata!) : [primary.model.metadata])
    : null;
  const maxAnisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
  const planned = frame ? planBasemapTiles(frame, imagerySource.maxNativeZoom) : undefined;
  const terrainImageries = located
    .filter((entry) => !entry.model.tilePyramid)
    .map((entry) =>
      createTerrainImagery(
        entry.model.metadata!,
        entry.group,
        entry.meshes,
        imagerySource.maxNativeZoom,
        maxAnisotropy,
        planned
      )
    );

  let refreshReferenceRelief = () => {};
  let lastReferenceRelief: string | undefined;
  let settleRelief = () => {};
  const reliefSettled = new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 25000);
    settleRelief = () => {
      clearTimeout(timeout);
      resolve();
    };
  });

  const balanceBasemapMaterials = () => {
    const state = getState();
    const active = state.analysisImagery?.balanceBasemap && state.surfaceLayers?.imagery !== false;
    const online = active && !imagerySource.custom ? contextBasemapTone() : null;
    terrainImageries.forEach((imagery) => imagery?.setTone(online));
    basemap?.setTone(online);
    for (const entry of entries) {
      for (const mesh of entry.meshes) {
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if (material.userData.preparedBasemap) setBasemapTone(material, active ? basemapTones.prepared : null);
        }
      }
    }
  };

  const basemap =
    frame && primary
      ? createRegionalBasemap(
          frame,
          primary.group.matrixWorld,
          (state) => {
            if (state.relief !== lastReferenceRelief) {
              lastReferenceRelief = state.relief;
              if (state.relief === 'ready' || state.relief === 'partial') refreshReferenceRelief();
            }
            if (state.relief !== 'loading' && state.status !== 'loading') settleRelief();
            callbacks().onBasemapState?.(state);
            balanceBasemapMaterials();
            onInvalidate();
            if (state.status !== 'loading') onScheduleViewImagery();
          },
          maxAnisotropy,
          (tile, bitmap) => {
            terrainImageries.forEach((imagery) => imagery?.tile(tile, bitmap));
            onInvalidate();
          },
          (hasGeographicPlacements ? located : [primary]).flatMap((entry) =>
            entry.model.metadata && entry.model.grid ? [{ metadata: entry.model.metadata, grid: entry.model.grid }] : []
          )
        )
      : null;
  if (basemap) scene.add(basemap.group);
  else settleRelief();

  const viewImagery =
    frame && primary
      ? createViewImagery(
          () => {
            const context = (basemap?.group.children ?? []).filter(
              (child): child is THREE.Mesh => child.visible && (child as THREE.Mesh).isMesh
            );
            const points = visibleImageryPoints(
              frame,
              primary.group.matrixWorld,
              camera,
              [...located.flatMap((entry) => entry.meshes), ...context],
              Math.max(5000, camera.position.distanceTo(onGetCameraTarget()) * 2.5)
            );
            return viewImageryTiles(
              frame,
              points,
              detailMaxZoom(),
              window.matchMedia('(pointer: coarse)').matches ? 64 : 256,
              Math.min(
                window.matchMedia('(pointer: coarse)').matches ? 8 : 32,
                Math.floor(renderer.capabilities.maxTextureSize / 256)
              )
            );
          },
          maxAnisotropy,
          (atlas) => {
            terrainImageries.forEach((imagery) => imagery?.setDetail(atlas));
            basemap?.setDetail(atlas);
          },
          () => onInvalidate(),
          (atlas) => {
            terrainImageries.forEach((imagery) => imagery?.setBase(atlas));
            basemap?.setBase(atlas);
          },
          (atlas) => {
            if (atlas) renderer.initTexture(atlas.texture);
            terrainImageries.forEach((imagery) => {
              const texture = imagery?.primeDetail(atlas);
              if (texture) renderer.initTexture(texture);
            });
          }
        )
      : null;
  if (viewImagery) host.append(viewImagery.status);

  balanceBasemapMaterials();

  const localImagery = createLocalTileImagery(entries, camera, renderer.capabilities.maxTextureSize, () =>
    onInvalidateImmediate()
  );
  const analysisDrape = createAnalysisDrape(
    entries,
    renderer.capabilities.maxTextureSize,
    () => onInvalidateImmediate(),
    maxAnisotropy,
    (state) => callbacks().onImageryState(state)
  );
  const initialAnalysis = getState().analysisImagery;
  void analysisDrape.set(initialAnalysis?.rasters ?? [], initialAnalysis?.opacity ?? 1);

  const optionalOverlays = createTerrainOverlays(
    host,
    entries,
    () => {
      onMarkLayoutDirty();
      onInvalidateImmediate();
    },
    (kind, message) => callbacks().onTerrainOverlayStatus?.(kind, message)
  );
  const initialOverlays = getState().terrainOverlays;
  if (initialOverlays) optionalOverlays.setOptions(initialOverlays);

  const profileOverlay = new THREE.Group();
  profileOverlay.name = 'profile-overlay';
  scene.add(profileOverlay);

  const focusMarker = document.createElement('div');
  focusMarker.className = 'map-profile-point';
  focusMarker.setAttribute('role', 'img');
  focusMarker.hidden = true;
  host.appendChild(focusMarker);
  const focusPosition = new THREE.Vector3();

  let scenarioOverlayGroup: THREE.Group | null = null;
  let devices: ReturnType<TerrainLayerAdapters<TFeed, THousehold>['createTrackingOverlay']> | null = null;
  const deviceProjection = new THREE.Vector3();

  const projectedWorld = (point: { x: number; y: number }): THREE.Vector3 | null => {
    for (const entry of entries) {
      if (!entry.model.metadata || !entry.model.grid) continue;
      const elevation = bilinearElevation(entry.model.grid, entry.model.metadata, point.x, point.y).elevation;
      if (elevation === undefined) continue;
      const p = projectedToScene(entry.model.metadata, point, elevation);
      return entry.group.localToWorld(new THREE.Vector3(p.x, p.y, p.z));
    }
    return basemap?.surfacePoint(point.x, point.y) ?? null;
  };

  const groundAt = (x: number, z: number): number | undefined => {
    for (const entry of entries) {
      const { metadata, grid } = entry.model;
      if (!metadata || !grid) continue;
      const local = entry.group.worldToLocal(new THREE.Vector3(x, 0, z));
      const { projected } = sceneToProjected(metadata, local);
      const elevation = terrainSurfaceElevation(grid, metadata, projected.x, projected.y);
      if (elevation === undefined) continue;
      const p = projectedToScene(metadata, projected, elevation);
      return entry.group.localToWorld(new THREE.Vector3(p.x, p.y, p.z)).y;
    }
    if (!basemap || !primary?.model.metadata) return undefined;
    const { projected } = sceneToProjected(
      primary.model.metadata,
      primary.group.worldToLocal(new THREE.Vector3(x, 0, z))
    );
    return basemap.surfacePoint(projected.x, projected.y)?.y;
  };

  const householdLayer = adapters.createHouseholdOverlay(
    host,
    (point) => {
      const world = projectedWorld(point);
      if (!world) return null;
      deviceProjection.copy(world).project(camera);
      return {
        x: ((deviceProjection.x + 1) * host.clientWidth) / 2,
        y: ((1 - deviceProjection.y) * host.clientHeight) / 2,
        visible: deviceProjection.z >= -1 && deviceProjection.z <= 1
      };
    },
    (id) => callbacks().onSelectHousehold?.(id)
  );

  let coverageMask: ReturnType<typeof createCoverageCanvas> | null = null;
  let stopCoverage = () => {};
  let endpointLayer: ReturnType<typeof createRouteEndpoints> | null = null;
  let contextLayer: ReturnType<typeof createContextAreaOverlay> | null = null;
  let mappedAreaGroup: THREE.Group | null = null;
  let referencePoints: ReturnType<typeof terrainReferencePoints> | null = null;
  let mappedLabel: ReturnType<TerrainLayerAdapters<TFeed, THousehold>['terrainAreaLabel']> = null;
  let scenarioMarkers: ReturnType<typeof createScenarioMarkers> | null = null;
  let renderedProfile: SurfaceProfile | null | undefined;
  let lastProfilePoint: { x: number; y: number; z: number } | null | undefined;

  const updateSurface = (): void => {
    const state = getState();
    const layers = state.surfaceLayers ?? state.scenarioProps?.layers;
    localImagery.setEnabled(layers?.imagery !== false);
    basemap?.setOptions(layers?.context !== false, layers?.imagery === false ? 'terrain' : 'satellite');
    terrainImageries.forEach((imagery) => imagery?.setVisible(layers?.context !== false && layers?.imagery !== false));
    viewImagery?.setEnabled(layers?.context !== false && layers?.imagery !== false);
    if (!basemap) {
      callbacks().onBasemapState?.({
        status: layers?.context === false || !entries.length ? 'off' : 'unavailable',
        style: layers?.imagery === false ? 'terrain' : 'satellite',
        loaded: 0,
        total: 0
      });
    }
    scene.background = new THREE.Color(state.theme === 'dark' ? '#151c1a' : '#e6e8df');
    originalMaterials.forEach((original, material) => {
      const imagery = layers?.imagery !== false;
      const nextMap = imagery ? original.map : null;
      if (material.map !== nextMap) {
        material.map = nextMap;
        material.needsUpdate = true;
      }
      material.color.copy(imagery ? original.color : new THREE.Color(state.theme === 'dark' ? '#354a50' : '#c8d5c4'));
      if (material.vertexColors !== (imagery && original.vertexColors)) {
        material.vertexColors = imagery && original.vertexColors;
        material.needsUpdate = true;
      }
    });
    balanceBasemapMaterials();
    ambient.intensity = Math.PI * (layers?.hillshade === false ? 1 : 0.54);
    sun.intensity = Math.PI * (layers?.hillshade === false ? 0 : 0.6);
    onInvalidateImmediate();
  };

  const clearProfileOverlay = (): void => {
    while (profileOverlay.children.length) {
      const child = profileOverlay.children[0];
      if (!child) continue;
      profileOverlay.remove(child);
      child.traverse((object) => {
        const line = object as THREE.Line;
        line.geometry?.dispose();
        const material = line.material as THREE.Material | undefined;
        material?.dispose();
      });
    }
  };

  const updateProfileOverlay = (): void => {
    const state = getState();
    const nextProfile = state.profile ?? null;
    if (nextProfile === renderedProfile) return;
    clearProfileOverlay();
    renderedProfile = nextProfile;
    if (nextProfile && nextProfile.geometry !== 'route') {
      nextProfile.segments.forEach((segment) => {
        const points = segment.map((index) => {
          const sample = nextProfile.samples[index];
          const metadata = state.profileMetadata;
          if (!metadata) return new THREE.Vector3();
          const scenePoint = projectedToScene(metadata, sample.projected, sample.elevation!);
          return new THREE.Vector3(scenePoint.x, scenePoint.y + 6, scenePoint.z);
        });
        if (points.length < 2) return;
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        const material = new THREE.LineBasicMaterial({ color: '#60a5fa', linewidth: 3, depthTest: false });
        const line = new THREE.Line(geometry, material);
        line.renderOrder = 9;
        profileOverlay.add(line);
      });
    }
  };

  const updateFocusMarker = (
    activeCamera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    flyoverActive: boolean,
    moveCamera: (position: THREE.Vector3, target: THREE.Vector3, duration?: number) => void
  ): void => {
    const state = getState();
    const point = state.focusPoint;
    focusMarker.hidden = !point;
    if (!point) {
      lastProfilePoint = point;
      return;
    }
    const changed = lastProfilePoint !== point;
    lastProfilePoint = point;
    const metadata = state.profileMetadata;
    if (!metadata) {
      focusMarker.hidden = true;
      return;
    }
    const world = projectedWorld(sceneToProjected(metadata, point).projected);
    if (!world) {
      focusMarker.hidden = true;
      return;
    }
    focusPosition.copy(world);
    focusPosition.y += 12;
    focusPosition.project(activeCamera);
    const x = ((focusPosition.x + 1) * host.clientWidth) / 2;
    const y = ((1 - focusPosition.y) * host.clientHeight) / 2;
    const dock = host.closest('.workspace')?.querySelector<HTMLElement>('#response-details');
    const box = host.getBoundingClientRect();
    const panel = dock?.getBoundingClientRect();
    const reserve =
      panel && getComputedStyle(dock!).visibility !== 'hidden' && panel.left >= box.left
        ? Math.max(0, box.right - panel.left)
        : 0;
    if (
      changed &&
      !flyoverActive &&
      (focusPosition.z < -1 ||
        focusPosition.z > 1 ||
        x < 50 ||
        x > host.clientWidth - reserve - 50 ||
        y < 50 ||
        y > host.clientHeight - 50)
    ) {
      const position = activeCamera.position.clone().add(world.clone().sub(target));
      const pose = cameraPoseBesideDock(activeCamera, position, world, reserve, host.clientWidth);
      moveCamera(pose.position, pose.target, 300);
    }

    focusMarker.hidden =
      focusPosition.z < -1 || focusPosition.z > 1 || x < 0 || y < 0 || x > host.clientWidth || y > host.clientHeight;
    focusMarker.style.transform = `translate(${x - 5}px,${y - 5}px)`;
    focusMarker.setAttribute(
      'aria-label',
      state.locale === 'vi' ? 'Vị trí đang đọc trên mặt cắt' : 'Current profile position'
    );
  };

  let lastRebuildArgs: Parameters<TerrainLayersController['rebuildScenarioOverlays']>[0] | null = null;

  const rebuildScenarioOverlays: TerrainLayersController['rebuildScenarioOverlays'] = (options) => {
    lastRebuildArgs = options;
    const state = getState();
    const focused = document.activeElement as HTMLElement | null;
    const focusId =
      focused?.closest('.map-marker-layer')?.parentElement === host ? focused.dataset.mapObject : undefined;
    scenarioMarkers?.dispose();
    scenarioMarkers = null;
    updateSurface();
    if (scenarioOverlayGroup) {
      scene.remove(scenarioOverlayGroup);
      disposeObjectGroup(scenarioOverlayGroup);
      scenarioOverlayGroup = null;
    }

    const sp = state.scenarioProps;
    const primaryModel = entries[0]?.model;
    referencePoints?.dispose();
    referencePoints = null;
    adapters.disposeTerrainAreas(mappedAreaGroup);
    mappedAreaGroup = null;
    mappedLabel?.dispose();
    mappedLabel = null;

    if (state.gisRecords) {
      mappedAreaGroup = new THREE.Group();
      const chosen = state.gisRecords.find((record) => record.id === state.gisSelectedId);
      referencePoints = terrainReferencePoints(
        host,
        state.gisRecords,
        state.gisSelectedId ?? null,
        entries,
        (id) => callbacks().onGisSelect?.(id),
        (x, y) => basemap?.surfacePoint(x, y),
        () => !getState().measureMode
      );
      for (const entry of entries) {
        if (!entry.model.metadata || !entry.model.grid) continue;
        const group = adapters.terrainLandslideAreas(
          state.gisRecords,
          entry.model.metadata,
          entry.model.grid,
          sp?.roads ?? [],
          state.gisSelectedId ?? null,
          { width: host.clientWidth, height: host.clientHeight },
          sp?.datasetVersion,
          state.fillOpacity
        );
        group.matrix.copy(entry.group.matrixWorld);
        group.matrixAutoUpdate = false;
        mappedAreaGroup.add(group);
        if (chosen && !mappedLabel) {
          mappedLabel = adapters.terrainAreaLabel(
            host,
            chosen,
            entry.model.metadata,
            entry.model.grid,
            entry.group.matrixWorld,
            state.locale
          );
        }
      }
      mappedAreaGroup.add(
        terrainReferenceRoads(
          state.gisRecords,
          entries,
          state.gisSelectedId ?? null,
          { width: host.clientWidth, height: host.clientHeight },
          (x, y) => basemap?.surfacePoint(x, y)
        )
      );
      scene.add(mappedAreaGroup);
    }

    if (sp && primaryModel?.metadata && primaryModel?.grid) {
      const primaryMetadata = primaryModel.metadata;
      const primaryInverse = entries[0].group.matrixWorld.clone().invert();
      const elevationAt = (x: number, y: number): number | undefined => {
        for (const entry of entries) {
          if (!entry.model.metadata || !entry.model.grid) continue;
          const elevation = terrainSurfaceElevation(entry.model.grid, entry.model.metadata, x, y);
          if (elevation === undefined) continue;
          if (entry === entries[0]) return elevation;
          const p = projectedToScene(entry.model.metadata, { x, y }, elevation);
          const local = new THREE.Vector3(p.x, p.y, p.z)
            .applyMatrix4(entry.group.matrixWorld)
            .applyMatrix4(primaryInverse);
          return sceneToProjected(primaryMetadata, local).elevation;
        }
        return undefined;
      };
      scenarioOverlayGroup = buildScenarioOverlays({
        surfaceFrames: entries.flatMap((entry) => (entry.model.metadata ? [entry.model.metadata] : [])),
        elevationAt,
        metadata: primaryModel.metadata,
        grid: primaryModel.grid,
        communities: sp.communities,
        hazards: sp.hazards,
        roads: sp.roads,
        contextRoads: sp.contextRoads,
        aoi: sp.aoi,
        selectedRoute: options.flyoverActive && state.flyoverRetainContext ? null : sp.selectedRoute,
        selectedCommunityId: sp.selectedCommunityId,
        selectedObjectId: sp.selectedObjectId,
        layers: sp.layers,
        appearance: sp.appearance,
        screenMarkers: true,
        resolution: { width: host.clientWidth, height: host.clientHeight }
      });
      scenarioOverlayGroup.position.copy(entries[0].group.position);
      scenarioOverlayGroup.scale.copy(entries[0].group.scale);
      scenarioOverlayGroup.visible = !options.flyoverActive || Boolean(state.flyoverRetainContext);
      scene.add(scenarioOverlayGroup);
      scenarioMarkers = createScenarioMarkers(host, {
        ...sp,
        focusId,
        elevationAt,
        routePlaces: state.routeEndpoints?.map((endpoint) => endpoint.point),
        metadata: primaryModel.metadata,
        grid: primaryModel.grid,
        interactive: !state.measureMode,
        transform: entries[0].group.matrixWorld,
        locale: state.locale,
        canExpandGroup: options.canExpandGroup,
        onExpandGroup: (points) => options.getViewControls()?.frameProjected?.(points),
        onPreviewFocus: (point) => options.getViewControls()?.focusProjected(point, detailInset(host)),
        onSelect: (hit) => callbacks().onSelectOverlayHit?.(hit)
      });
    }

    endpointLayer?.dispose();
    endpointLayer = null;
    if (state.routeEndpoints?.length && entries.length) {
      endpointLayer = createRouteEndpoints(
        host,
        state.routeEndpoints.map((endpoint) => ({
          ...endpoint,
          reusePlaceSymbol: hasRoutePlaceSymbol(endpoint.point, sp)
        })),
        projectedWorld,
        { width: host.clientWidth, height: host.clientHeight }
      );
      scene.add(endpointLayer.group);
    }

    contextLayer?.dispose();
    contextLayer = null;
    if (state.contextGeometry && entries.length) {
      contextLayer = createContextAreaOverlay(
        host,
        state.contextGeometry,
        state.selectedContextAreaId ?? null,
        projectedWorld,
        state.locale,
        () => !getState().measureMode && !options.flyoverActive,
        { width: host.clientWidth, height: host.clientHeight }
      );
      contextLayer.group.visible = !options.flyoverActive || Boolean(state.flyoverContext);
      scene.add(contextLayer.group);
    }

    for (const group of [scenarioOverlayGroup, mappedAreaGroup, contextLayer?.group]) {
      if (group) applyDrawingOrder(group);
    }
    onMarkLayoutDirty();
    onInvalidateImmediate();
    if (options.cameraInitialized) {
      camera.updateMatrixWorld();
      referencePoints?.update(camera);
      contextLayer?.update(camera);
      endpointLayer?.update(camera);
      scenarioMarkers?.update(camera);
      mappedLabel?.update(camera);
      const declutterArea = host.closest('.map-area');
      declutterSymbols(declutterArea instanceof HTMLElement ? declutterArea : host);
    }
  };

  refreshReferenceRelief = () => {
    if (lastRebuildArgs) rebuildScenarioOverlays(lastRebuildArgs);
    onInvalidate();
    callbacks().onRefreshReliefReady?.();
  };

  const updateDevices = (flyoverActive: boolean, getViewControls: () => ViewControls | null) => {
    devices?.dispose();
    devices = null;
    const state = getState();
    const cb = callbacks();
    if (state.deviceFeed) {
      devices = adapters.createTrackingOverlay(
        host,
        state.deviceFeed,
        state.locale,
        (point) => {
          const world = projectedWorld(point);
          if (!world) return null;
          deviceProjection.copy(world).project(camera);
          return {
            x: ((deviceProjection.x + 1) * host.clientWidth) / 2,
            y: ((1 - deviceProjection.y) * host.clientHeight) / 2,
            visible: deviceProjection.z >= -1 && deviceProjection.z <= 1
          };
        },
        () => !getState().measureMode && !getState().pointPickActive && !flyoverActive,
        (id) => callbacks().onSelectOverlayHit?.({ type: 'road', id }),
        (point) => getViewControls()?.focusProjected(point, detailInset(host)),
        cb.onSelectDevice ? (id) => callbacks().onSelectDevice?.(id) : undefined,
        () => getState().selectedDeviceId ?? null
      );
    }
  };

  const updateHouseholds = () => {
    const state = getState();
    householdLayer.set(state.households ?? [], state.selectedHouseholdId ?? null, state.locale);
  };

  const updateCoverage = () => {
    stopCoverage();
    coverageMask?.dispose();
    coverageMask = null;
    const state = getState();
    const coverage = state.rescueCoverage;
    const coverageLayers = coverage?.layers;
    if (!coverage || !coverageLayers || !state.rescueCoverageOnMap) return;
    coverageMask = createCoverageCanvas(
      host,
      (point) => {
        const world = projectedWorld(point);
        if (!world) return null;
        deviceProjection.copy(world).project(camera);
        return deviceProjection.z >= -1 && deviceProjection.z <= 1
          ? {
              x: ((deviceProjection.x + 1) * host.clientWidth) / 2,
              y: ((1 - deviceProjection.y) * host.clientHeight) / 2
            }
          : null;
      },
      coverage.spots,
      () => coverageLayers,
      coverage.rescued,
      false,
      0.32
    );
    let last = 0;
    stopCoverage = coverage.subscribe(() => {
      if (performance.now() - last > 200) {
        last = performance.now();
        coverageMask?.draw();
      }
    });
    coverageMask.draw();
  };

  const updateScreenOverlays = (
    activeCamera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    azimuthalAngle: number,
    declutterHost: HTMLElement
  ) => {
    const state = getState();
    mapReference.update(
      activeCamera,
      target,
      azimuthalAngle,
      state.mapMode,
      state.locale,
      entries[0]?.model.metadata,
      entries[0]?.group.matrixWorld
    );
    referencePoints?.update(activeCamera);
    contextLayer?.update(activeCamera);
    endpointLayer?.update(activeCamera);
    devices?.update();
    householdLayer.update();
    if (mappedAreaGroup) hideIllegibleAreas(mappedAreaGroup, activeCamera, host.clientHeight, state.gisSelectedId);
    if (contextLayer)
      hideIllegibleAreas(contextLayer.group, activeCamera, host.clientHeight, state.selectedContextAreaId);
    scenarioMarkers?.update(activeCamera);
    mappedLabel?.update(activeCamera);
    optionalOverlays.updateLabels(activeCamera);
    coverageMask?.draw();
    declutterSymbols(declutterHost);
  };

  const syncBreath = (now: number, reducedMotion: boolean): boolean => {
    const factor = reducedMotion ? 1 : breathFactor(now);
    let changed = false;
    const materials = scenarioOverlayGroup?.visible
      ? (scenarioOverlayGroup.userData.warningMaterials as LineMaterial[] | undefined)
      : undefined;
    if (materials && applyWarningBreath(materials, factor, !reducedMotion)) changed = true;
    const approaches = scenarioOverlayGroup?.visible
      ? (scenarioOverlayGroup.userData.approachMaterials as LineMaterial[] | undefined)
      : undefined;
    for (const material of approaches ?? []) {
      if (Math.abs(material.opacity - factor) > 0.002) {
        material.opacity = factor;
        changed = true;
      }
    }
    if (applyBreath(mappedAreaGroup, factor)) changed = true;
    if (contextLayer?.group.visible && applyBreath(contextLayer.group, factor)) changed = true;
    return changed;
  };

  const setResolution = (width: number, height: number) => {
    contextLayer?.resolution(width, height);
    endpointLayer?.resolution(width, height);
    scenarioOverlayGroup?.traverse((object) => {
      const material = (object as THREE.Mesh).material as THREE.Material & { resolution?: THREE.Vector2 };
      material?.resolution?.set(width, height);
    });
    mappedAreaGroup?.traverse((object) => {
      const material = (object as THREE.Mesh).material as THREE.Material & { resolution?: THREE.Vector2 };
      material?.resolution?.set(width, height);
    });
  };

  updateSurface();

  return {
    frame,
    reliefSettled,
    optionalOverlays,
    analysisDrape,
    viewImagery,
    basemap,
    getScenarioOverlayGroup: () => scenarioOverlayGroup,
    getMappedAreaGroup: () => mappedAreaGroup,
    getContextAreaGroup: () => contextLayer?.group ?? null,
    setActiveContextArea: (areaId) => contextLayer?.setActiveArea(areaId),
    projectedWorld,
    groundAt,
    setMoving(moving) {
      basemap?.setMoving(moving);
      viewImagery?.setMoving(moving);
      localImagery.setMoving(moving);
    },
    scheduleImagery(flyoverActive, interacting) {
      if (flyoverActive || interacting) return;
      viewImagery?.schedule();
      localImagery.schedule();
    },
    setGroundPixel(metresPerPixel) {
      analysisDrape.setGroundPixel(metresPerPixel);
    },
    retryBasemap() {
      basemap?.retry();
      viewImagery?.retry();
    },
    updateSurface,
    rebuildScenarioOverlays,
    updateDevices,
    updateHouseholds,
    updateCoverage,
    updateProfileOverlay,
    updateFocusMarker,
    updateScreenOverlays,
    syncBreath,
    setResolution,
    enterFlyover({ retainContext, showContext, rebuild }) {
      if (contextLayer) contextLayer.group.visible = showContext;
      if (retainContext) {
        rebuild();
        const roads = getState().scenarioProps?.roads ?? [];
        scenarioOverlayGroup?.traverse((object) => {
          const id = object.userData.id;
          if (roads.some((road) => (road.sourceRoadId ?? road.id) === id && road.status === 'blocked')) {
            object.renderOrder = 60;
          }
        });
      } else if (scenarioOverlayGroup) {
        scenarioOverlayGroup.visible = false;
      }
    },
    dispose() {
      contextLayer?.dispose();
      endpointLayer?.dispose();
      devices?.dispose();
      householdLayer.dispose();
      stopCoverage();
      coverageMask?.dispose();
      optionalOverlays.dispose();
      localImagery.dispose();
      analysisDrape.dispose();
      clearProfileOverlay();
      scenarioMarkers?.dispose();
      adapters.disposeTerrainAreas(mappedAreaGroup);
      mappedLabel?.dispose();
      referencePoints?.dispose();
      mapReference.dispose();
      viewImagery?.dispose();
      terrainImageries.forEach((imagery) => imagery?.dispose());
      settleRelief();
      basemap?.dispose();
      focusMarker.remove();
    }
  };
}
