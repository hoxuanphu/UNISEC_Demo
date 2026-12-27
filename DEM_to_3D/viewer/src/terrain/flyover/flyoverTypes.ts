import type { ScenarioAsset } from '../../data/scenarioManifest';
import type { MapContextGeometry } from '../../map-engine/core';
import type { ImageryRaster } from '../../map-engine/core/analysisImageryCore';

export type FlyoverPhotoAsset = {
  name: string;
  capturedAt: string;
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  headingDeg: number | null;
  camera: string;
  image: ScenarioAsset & { width: number; height: number };
  thumb: ScenarioAsset & { width: number; height: number };
};

type Localized = [vi: string, en: string];

export type FlyoverInput = {
  /** Changes whenever the route, its stops or their status change. */
  key: string;
  cameraMode?: 'corridor' | 'network';
  retainContext?: boolean;
  context?: MapContextGeometry;
  route: Array<{ x: number; y: number }>;
  overviewPoints?: Array<{ x: number; y: number }>;
  start: Localized;
  end: Localized;
  stops: Array<{
    id: string;
    name: Localized;
    projected: { x: number; y: number };
    areaHa?: number;
    status: 'reported' | 'suspected';
    photo?: FlyoverPhotoAsset;
    photoRole?: 'evidence' | 'illustrative';
    photoCaption?: Localized;
  }>;
  /** Actual mapped extents used to frame neighbouring scars, never generated evidence. */
  areas: Array<{ id: string; center: { x: number; y: number }; radius: number }>;
  imagery: ImageryRaster[];
  imageryOpacity: number;
  imageryLabel: Localized;
  /** Named places drawn into every frame, so an exported video reads like the map. */
  places?: Array<{ name: Localized; kind: 'community' | 'staging' | 'hlz'; projected: { x: number; y: number } }>;
  /** People cut off, from the resident app: drawn wherever they come into view. */
  alerts?: Array<{ id: string; projected: { x: number; y: number }; people: number }>;
  /** The closing card: what the route is and what is on it. */
  summary?: { title: Localized; stats: Array<{ value: Localized; label: Localized }> };
};
