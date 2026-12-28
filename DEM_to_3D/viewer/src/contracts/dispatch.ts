import type { FootPath, ScenarioRoute } from '../types/dear';

export type ProjectedPoint = { x: number; y: number };

export type RescueBase = {
  id: string;
  name: [vi: string, en: string];
  projected: ProjectedPoint;
};

export type DispatchTarget = {
  id: string;
  name: [string, string];
  point: ProjectedPoint;
};

export type DispatchPhase = 'pending' | 'accepted' | 'declined' | 'contact' | 'handover';

export const DISPATCH_PHASES: readonly DispatchPhase[] = ['pending', 'accepted', 'declined', 'contact', 'handover'];

export type DispatchPhaseV2 =
  'pending' | 'accepted' | 'declined' | 'en_route' | 'contact' | 'handover' | 'returning' | 'arrived';

export const DISPATCH_PHASES_V2: readonly DispatchPhaseV2[] = [
  'pending',
  'accepted',
  'declined',
  'en_route',
  'contact',
  'handover',
  'returning',
  'arrived'
];

export type DispatchStatusV2 =
  'active' | 'suspended' | 'recalling' | 'returning' | 'completed' | 'declined' | 'cancelled';

export const DISPATCH_STATUSES_V2: readonly DispatchStatusV2[] = [
  'active',
  'suspended',
  'recalling',
  'returning',
  'completed',
  'declined',
  'cancelled'
];

export type DispatchTerrainLeg = Omit<FootPath, 'points'> & { from: number; to: number };

export type DispatchMode = 'foot' | 'vehicle';

export type DispatchOrder = {
  schema: 1 | 2;
  id: string;
  at: number;
  target: DispatchTarget;
  teamId: string;
  baseId: string;
  points: ProjectedPoint[];
  roadIds: string[];
  gapM: number;
  /** Optional legacy terrain-following continuation path after the mapped road ends. */
  approachPoints?: ProjectedPoint[];
  /** True when no connected road exists and `points` is a terrain-following path. */
  terrainOnly?: boolean;
  /** Inclusive indices into the single ordered polyline, including interior terrain bridges. */
  terrainLegs?: DispatchTerrainLeg[];
  mode?: DispatchMode;
  phase?: DispatchPhase;
  phaseAt?: number;
  /** Only the pending order carries routes for the same incident target. */
  alternatives?: DispatchOrder[];
  choiceId?: string;
  /** Display name of the chosen rescue approach option. */
  routeLabel?: [string, string];
  recalledAt?: number;
  /** Optional additive v2 fields populated by the authoritative API backend. */
  serverId?: string;
  version?: number;
  hazardRevision?: number;
  status?: DispatchStatusV2;
  phaseV2?: DispatchPhaseV2;
};

export type DispatchLegV2 = {
  sequenceNo: number;
  kind: 'road' | 'terrain';
  roadId: string | null;
  fromIndex: number;
  toIndex: number;
  terrainMetrics?: Record<string, unknown>;
};

export type DispatchOptionV2 = {
  id: string;
  baseId: string;
  mode: DispatchMode;
  isPrimary: boolean;
  direction: 'outbound' | 'return';
  routeGeom: { type: 'LineString'; coordinates: number[][] };
  checkedHazardRevision: number;
  legs: DispatchLegV2[];
};

export type DispatchOrderV2 = {
  id: string;
  incidentId: string;
  teamId: string;
  teamCode?: string;
  revisionId: string;
  networkVersion: string;
  version: number;
  baseId: string;
  targetRef: string;
  mode: DispatchMode;
  phase: DispatchPhaseV2;
  phaseAt: string;
  status: DispatchStatusV2;
  hazardRevision: number;
  routeLabel: [string, string] | string[];
  chosenOptionId: string | null;
  gapM: number;
  dispatchedAt: string;
  recalledAt: string | null;
  options: DispatchOptionV2[];
};

export const DISPATCH_TEAM_ID = 'CH-05';
export const dispatchTeamId = DISPATCH_TEAM_ID;

/**
 * Simulation-only safety thresholds used in the demo scenario.
 * Operational deployments must supply validated engineering and EO thresholds per incident.
 */
export const SIMULATION_RESCUE_THRESHOLDS = {
  reportedLandslideBufferM: 55,
  maxSafeDemSlopeDeg: 30
} as const;

export type RescueApproachStrategy =
  'nearest-foot' | 'alternate-base' | 'vehicle-gentle' | 'detour-road' | 'detour-terrain';

export type RescueApproachOption = {
  id: string;
  rank: number;
  baseId: string;
  baseName: [vi: string, en: string];
  basePoint: ProjectedPoint;
  mode: DispatchMode;
  strategy: RescueApproachStrategy;
  title: [vi: string, en: string];
  route: ScenarioRoute;
  roadLengthM: number;
  terrainLengthM: number;
  ascentM: number;
  descentM: number;
  maxGrade: number;
  /** Peak 2D DEM terrain slope angle (degrees) along terrain sections. */
  maxSlopeDeg: number;
  /** Metres of terrain crossing DEM landslide-risk slopes above the simulation threshold. */
  terrainHazardM: number;
  /** Metres of mapped road flagged with landslide risk. */
  roadRiskM: number;
  /** Metres of mapped road unverified. */
  roadUncertainM: number;
  /** True when the entire route avoids mapped/reported landslide risk and steep DEM risk slopes. */
  safe: boolean;
  terrainLegs: DispatchTerrainLeg[];
  excluded: boolean;
  roadIds: string[];
};

export type ResidentGuidance = {
  schema: 1;
  startedAt?: number;
  pausedAt?: number;
  id: string;
  recipientId: string;
  mode: 'hold' | 'route';
  issuedAt: string;
  issuedBy: string;
  origin: ProjectedPoint;
  destination: RescueBase | null;
  roadIds: string[];
};
