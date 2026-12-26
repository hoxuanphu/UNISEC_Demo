import type { MapContextGeometry } from './contextGeometry';
import type { ImageryRaster } from '../imagery/analysisImagery';
import type { MutableRefObject } from 'react';
import type { Locale, ScenarioRoute } from '../../types/dear';
import type { TerrainMetadata } from '../../types/terrain';
import type { LocalRoadAreaLink } from '../../data/localNetwork';
import type {
  BasemapState,
  BasemapStyle,
  MapContextRequest,
  MapScene,
  OverlayHit,
  ViewControls
} from '../../map-engine/core';

export type { BasemapState, BasemapStyle, MapContextRequest, MapScene, OverlayHit, ViewControls };

/** The rescue picture for the overview's fog of war, read on demand and redrawn on `subscribe`. */
export type RescueCoverage = {
  layers?: import('../presence/rescueCoverage').CoverageLayers;
  onOpenLayers?: () => void;
  selected?: () => { point: { x: number; y: number }; label: string } | null;
  spots: () => readonly import('../presence/rescueCoverage').CoverageSpot[];
  rescued: () => ReadonlyArray<{ x: number; y: number }>;
  subscribe: (listener: () => void) => () => void;
  /** Projected points the coverage view frames: the commune. */
  focus: ReadonlyArray<{ x: number; y: number }>;
};

export type MapDisplayProps = {
  locale?: Locale;
  /** Location rendering is read-only; scenario signals never change GPS evidence or road assessments. */
  selectedDeviceId?: string | null;
  /** The phone's own device in the feed, drawn as "You"; and the way the phone faces, in degrees from north. */
  selfDeviceId?: string | null;
  selfHeading?: number | null;
  onSelectDevice?: (id: string) => void;
  deviceFeed?: import('../tracking/deviceFeed').LocationFeed | null;
  routeSimulation?: import('../routes/routeSimulation').RouteSimulation | null;
  /** Choosing route endpoints takes priority over feature inspection. */
  pointPickActive?: boolean;
  onPointPick?: (latitude: number, longitude: number, roadId?: string) => void;
  contextGeometry?: MapContextGeometry;
  contextAlwaysVisibleAreaIds?: string[];
  roadAreaLinks?: LocalRoadAreaLink[];
  showRoadAreaLinks?: boolean;
  selectedContextAreaId?: string | null;
  onSelectContextArea?: (id: string) => void;
  /** Resident map: other unblocked routes, tappable to choose, and closure signs on blocked roads. */
  alternativeRoutes?: import('../../types/dear').ScenarioRoute[];
  onChooseRoute?: (id: string) => void;
  roadAlerts?: import('../../types/dear').RoadSegment[];
  /** Blocked corridor for comparison only; never offered as a route choice. */
  comparisonRoute?: ScenarioRoute | null;
  onInspectRoad?: (id: string) => void;
  rescueCoverage?: RescueCoverage;
  rescueCoverageOnMap?: boolean;
  /** Field huts with people from the resident app, with where each stands; those needing a responder are drawn. */
  households?: import('../presence/householdStatus').HouseholdView[];
  selectedHouseholdId?: string | null;
  onSelectHousehold?: (id: string) => void;
  /** Hide context areas below this zoom, where they would only be specks. */
  contextMinZoom?: number;
  /** Prepared EO rendering drawn above the basemap and below every vector layer. */
  analysisImagery?: { rasters: ImageryRaster[]; opacity: number; balanceBasemap?: boolean };
  scenarioProps?: MapScene;
  onSelectOverlayHit?: (hit: OverlayHit) => void;
  viewControlRef?: MutableRefObject<ViewControls | null>;
  onViewReady?: () => void;
  onOrbitChange?: (enabled: boolean) => void;
  onBasemapState?: (state: BasemapState) => void;
  focusPoint?: { x: number; y: number; z: number } | null;
  profileMetadata?: TerrainMetadata;
};
