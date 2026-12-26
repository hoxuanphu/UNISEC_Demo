import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FlyoverInput } from '../features/flyover/flyoverInput';
import '../features/flyover/flyover.css';
import { ImageryStatus, type ImageryLoadState } from '../features/imagery/ImageryStatus';
import { terrainAreaLabel } from '../features/landslides/terrainAreaLabel';
import { disposeTerrainAreas, terrainLandslideAreas } from '../features/landslides/terrainAreas';
import { useLandslideAppearance } from '../features/landslides/useLandslideAppearance';
import '../features/map/context-areas.css';
import type { MapDisplayProps, ViewControls } from '../features/map/mapContracts';
import { responseOverviewPoints } from '../features/map/responseOverview';
import { createHouseholdOverlay } from '../features/presence/householdOverlay';
import type { TerrainOverlayOptions } from '../features/terrain/useTerrainOverlays';
import '../features/terrain/terrain-overlays.css';
import { createTrackingOverlay } from '../features/tracking/trackingOverlay';
import '../features/tracking/tracked-devices.css';
import type { GeometryRecord } from '../geo/vector/types';
import { createTerrainEngine, type TerrainEngineHandle } from '../map-engine/three';
import type { FlyoverState } from '../terrain/flyover/flyoverController';
import type { GeographicPlacement } from '../terrain/geographic';
import type { SurfaceProfile } from '../terrain/profile';
import type { RouteEndpoint } from '../terrain/routeEndpoints';
import type { LoadedModel, TerrainMetadata, TerrainPoint } from '../types/terrain';

export type TerrainViewerProps = MapDisplayProps & {
  surfaceLayers?: Record<string, boolean>;
  terrainOverlays?: TerrainOverlayOptions;
  onTerrainOverlayStatus?: (kind: 'contours' | 'sar', message: string | null) => void;
  models: LoadedModel[];
  routeEndpoints?: RouteEndpoint[];
  geographicPlacements?: GeographicPlacement[];
  measureMode?: boolean;
  onPick?: (point: TerrainPoint, metadata: TerrainMetadata) => void;
  profile?: SurfaceProfile | null;
  mapMode?: '3d' | '2d';
  theme?: 'light' | 'dark';
  onUnavailable?: () => void;
  gisRecords?: GeometryRecord[];
  gisSelectedId?: string | null;
  onGisSelect?: (id: string) => void;
  /** Route flyover: what to fly, and where its playback state goes. */
  flyover?: FlyoverInput | null;
  onFlyoverState?: (state: FlyoverState) => void;
};

/** Thin React adapter mounting the pure-TS Three.js TerrainEngine with feature overlay factories. */
export function TerrainViewer(props: TerrainViewerProps): JSX.Element {
  const {
    models,
    surfaceLayers,
    terrainOverlays,
    analysisImagery,
    geographicPlacements,
    measureMode = false,
    focusPoint,
    profile = null,
    profileMetadata,
    mapMode = '3d',
    theme = 'light',
    locale = 'vi',
    scenarioProps,
    deviceFeed,
    selectedDeviceId,
    households,
    selectedHouseholdId,
    rescueCoverage,
    rescueCoverageOnMap,
    gisRecords,
    gisSelectedId,
    flyover,
    routeEndpoints,
    contextGeometry,
    selectedContextAreaId
  } = props;

  const { fillOpacity } = useLandslideAppearance();
  const [imageryState, setImageryState] = useState<ImageryLoadState>('off');
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<TerrainEngineHandle | null>(null);
  const liveRef = useRef({ props, fillOpacity });
  liveRef.current = { props, fillOpacity };

  // Controls remove document listeners through canvas.getRootNode(). Tear them
  // down before React detaches the host, while that root is still the document.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let ownedControls: ViewControls | null = null;
    const engine = createTerrainEngine({
      host,
      models,
      geographicPlacements,
      getState: () => {
        const { props: current, fillOpacity: opacity } = liveRef.current;
        return {
          mapMode: current.mapMode ?? '3d',
          theme: current.theme ?? 'light',
          locale: current.locale ?? 'vi',
          measureMode: current.measureMode ?? false,
          fillOpacity: opacity,
          surfaceLayers: current.surfaceLayers,
          terrainOverlays: current.terrainOverlays,
          analysisImagery: current.analysisImagery,
          scenarioProps: current.scenarioProps,
          pointPickActive: current.pointPickActive,
          deviceFeed: current.deviceFeed,
          selectedDeviceId: current.selectedDeviceId,
          households: current.households,
          selectedHouseholdId: current.selectedHouseholdId,
          rescueCoverage: current.rescueCoverage,
          rescueCoverageOnMap: current.rescueCoverageOnMap,
          gisRecords: current.gisRecords,
          gisSelectedId: current.gisSelectedId,
          routeEndpoints: current.routeEndpoints,
          contextGeometry: current.contextGeometry,
          selectedContextAreaId: current.selectedContextAreaId,
          focusPoint: current.focusPoint,
          profile: current.profile ?? null,
          profileMetadata: current.profileMetadata,
          flyover: current.flyover ?? null
        };
      },
      adapters: {
        createTrackingOverlay,
        createHouseholdOverlay,
        terrainLandslideAreas,
        disposeTerrainAreas,
        terrainAreaLabel,
        responseOverviewPoints
      },
      callbacks: () => {
        const current = liveRef.current.props;
        return {
          onUnavailable: current.onUnavailable,
          onViewReady: current.onViewReady,
          onOrbitChange: current.onOrbitChange,
          onBasemapState: current.onBasemapState,
          onTerrainOverlayStatus: current.onTerrainOverlayStatus,
          onImageryState: setImageryState,
          onSelectOverlayHit: current.onSelectOverlayHit,
          onPointPick: current.onPointPick,
          onSelectDevice: current.onSelectDevice,
          onSelectHousehold: current.onSelectHousehold,
          onGisSelect: current.onGisSelect,
          onSelectContextArea: current.onSelectContextArea,
          onPick: current.onPick,
          onFlyoverState: current.onFlyoverState,
          onViewControlsChange: (controls) => {
            const ref = current.viewControlRef;
            if (!ref) return;
            if (controls) {
              ownedControls = controls;
              ref.current = controls;
            } else if (ref.current === ownedControls) {
              ref.current = null;
              ownedControls = null;
            }
          }
        };
      }
    });
    engineRef.current = engine;
    return () => {
      engineRef.current = null;
      engine?.dispose();
    };
  }, [geographicPlacements, models]);

  useEffect(() => {
    engineRef.current?.updateDevices();
  }, [deviceFeed, locale, selectedDeviceId]);
  useEffect(() => {
    engineRef.current?.updateCoverage();
  }, [rescueCoverage, rescueCoverageOnMap]);
  useEffect(() => {
    engineRef.current?.updateHouseholds();
  }, [households, selectedHouseholdId, locale]);
  useEffect(() => {
    if (terrainOverlays) engineRef.current?.setTerrainOverlays(terrainOverlays);
  }, [terrainOverlays]);
  useEffect(() => {
    engineRef.current?.setAnalysisImagery(analysisImagery?.rasters ?? [], analysisImagery?.opacity ?? 1);
  }, [analysisImagery]);
  useEffect(() => {
    engineRef.current?.setFlyoverInput(flyover ?? null);
  }, [flyover]);
  useEffect(() => {
    engineRef.current?.updateScenario();
  }, [
    scenarioProps?.aoi,
    scenarioProps?.layers,
    scenarioProps?.appearance,
    scenarioProps?.communities,
    scenarioProps?.responseSites,
    scenarioProps?.hazards,
    scenarioProps?.roads,
    scenarioProps?.contextRoads,
    scenarioProps?.selectedRoute,
    scenarioProps?.selectedCommunityId,
    scenarioProps?.selectedObjectId,
    locale,
    gisRecords,
    gisSelectedId,
    measureMode,
    fillOpacity,
    contextGeometry,
    selectedContextAreaId,
    routeEndpoints
  ]);
  useLayoutEffect(() => {
    engineRef.current?.setMode(mapMode);
  }, [mapMode]);
  useEffect(() => {
    engineRef.current?.updateSurface();
  }, [theme, surfaceLayers]);
  useEffect(() => {
    engineRef.current?.invalidate();
  }, [focusPoint, profile, measureMode, profileMetadata]);

  return (
    <div
      ref={hostRef}
      className="terrain-viewer"
      aria-label={locale === 'vi' ? `Bản đồ địa hình ${mapMode.toUpperCase()}` : `${mapMode.toUpperCase()} terrain map`}
    >
      <ImageryStatus
        state={imageryState}
        locale={locale}
        onRetry={() =>
          engineRef.current?.setAnalysisImagery(
            liveRef.current.props.analysisImagery?.rasters ?? [],
            liveRef.current.props.analysisImagery?.opacity ?? 1
          )
        }
      />
    </div>
  );
}
