import type { LocalRoadAreaLink } from '../../data/localNetwork';
import type { ResponsePriority } from '../../domain/landslides/responsePriority';
import type { AnalysisArea, Community, Hazard, ResponseSite, RoadSegment, ScenarioRoute } from '../../types/dear';

export type LayerAppearance = {
  imageryOpacity: number;
  roadPalette?: 'schematic';
  networkOpacity: number;
  labels: 'auto' | 'selected' | 'none';
  roads: 'all' | 'affected';
};

export const defaultLayerAppearance: LayerAppearance = {
  imageryOpacity: 1,
  networkOpacity: 0.65,
  labels: 'auto',
  roads: 'all'
};

export function clampOpacity(value: number): number {
  return Number.isFinite(value) ? Math.max(0.3, Math.min(1, value)) : 1;
}

export function showRoad(status: string, selected: boolean, filter: LayerAppearance['roads']): boolean {
  return selected || filter === 'all' || status !== 'open';
}

/** Read-only reference geometry, separate from incident findings and routing state. */
export type ContextArea = {
  id: string;
  name: [vi: string, en: string];
  kind: 'water' | 'landslide';
  coordinates: number[][];
  center: { x: number; y: number };
  radius: number;
  source: 'demo';
  responsePriority?: ResponsePriority;
};

export type ContextClosure = { id: string; point: { x: number; y: number } };
export type MapContextGeometry = { areas: ContextArea[]; closures: ContextClosure[] };

/** Shared display contract. It contains no Leaflet or Three.js objects. */
export type MapScene = {
  datasetVersion?: string;
  aoi?: AnalysisArea;
  communities: Community[];
  responseSites?: ResponseSite[];
  hazards: Hazard[];
  roads: RoadSegment[];
  /**
   * Separate local graph for map context and explicit point-to-point searches.
   * It never changes the incident's assessed roads or village access routes.
   */
  contextRoads?: RoadSegment[];
  roadAreaLinks?: LocalRoadAreaLink[];
  selectedRoute: ScenarioRoute | null;
  selectedCommunityId: string | null;
  selectedObjectId: string | null;
  layers: Record<string, boolean>;
  appearance?: LayerAppearance;
};

export type BasemapStyle = 'satellite' | 'terrain';
export type BasemapState = {
  provider?: 'configured' | 'eox';
  relief?: 'loading' | 'ready' | 'partial' | 'error';
  status: 'off' | 'loading' | 'ready' | 'partial' | 'error' | 'unavailable';
  style: BasemapStyle;
  loaded: number;
  total: number;
};

export type MapCoverageLayers = {
  fog: boolean;
  need: boolean;
  unverified: boolean;
  team: boolean;
  rescued: boolean;
};

export type MapCoverageSpot = {
  kind: 'reached' | 'team' | 'need' | 'unverified';
  point: { x: number; y: number };
  radiusM: number;
  accessPending?: boolean;
};

export type MapRescueCoverage = {
  layers?: MapCoverageLayers;
  onOpenLayers?: () => void;
  selected?: () => { point: { x: number; y: number }; label: string } | null;
  spots: () => readonly MapCoverageSpot[];
  rescued: () => ReadonlyArray<{ x: number; y: number }>;
  subscribe: (listener: () => void) => () => void;
  /** Projected points the coverage view frames: the commune. */
  focus: ReadonlyArray<{ x: number; y: number }>;
};

export type MapFlyoverControls = {
  setPlaybackRate: (rate: number) => void;
  play: () => Promise<void>;
  pause: () => void;
  resume: () => void;
  seek: (time: number) => void;
  exit: () => void;
  exportVideo: (onProgress: (fraction: number) => void, signal: AbortSignal) => Promise<Blob>;
};

export type ViewControls = {
  /** Projected footprint at the camera target's elevation, updated only as the view changes. */
  getVisibleArea?: () => ReadonlyArray<{ x: number; y: number }>;
  subscribeView?: (listener: () => void) => () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetView: () => void;
  frameProjected?: (points: Array<{ x: number; y: number }>, inset?: { right?: number; bottom?: number }) => void;
  retryBasemap: () => void;
  setOrbit?: (enabled: boolean) => void;
  /** Centre a point in the part of the map not covered by floating panels (`inset` in px). */
  focusProjected: (point: { x: number; y: number }, inset?: { right?: number }) => void;
  /** Pan without changing zoom or terrain viewing angle. Used by the overview map. */
  panProjected?: (point: { x: number; y: number }, inset?: { right?: number }) => void;
  /** Route flyover playback and video export (3D only). */
  flyover?: MapFlyoverControls;
};
