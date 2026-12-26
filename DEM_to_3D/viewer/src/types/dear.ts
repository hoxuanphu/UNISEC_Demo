export type Locale = 'vi' | 'en';
export type FontChoice = 'modern' | 'plex' | 'classic' | 'source';

export type IncidentTimelineItem = [time: string, viTitle: string, enTitle: string, viDesc: string, enDesc: string];

export type IncidentSource = {
  id: string;
  name: [vi: string, en: string];
  observedAt: string;
  observedAtUpdated?: string;
  note: [vi: string, en: string];
};

export type IncidentModel = {
  id: string;
  title?: [vi: string, en: string];
  mode: string;
  schemaVersion: string;
  triggeredAt: string;
  asOf: string;
  asOfUpdated: string;
  timeline: IncidentTimelineItem[];
  sources: IncidentSource[];
};

export type CommunityFinding = {
  kind: 'report' | 'gap' | 'context';
  label: [vi: string, en: string];
  value: [vi: string, en: string];
  hazardId?: string;
  source?: [vi: string, en: string];
  observedAt?: string;
  receivedAt?: string;
};

/** Tuple records are accepted for compatibility with earlier snapshot packets. */
export type CommunityFact = CommunityFinding | [vi: string, en: string, viSource: string, enSource: string];

export type Community = {
  id: string;
  name: string;
  labelMode?: 'auto' | 'show' | 'hide';
  commune: string;
  prio: 1 | 2 | 3;
  pop: number;
  hh: number;
  desc: [vi: string, en: string];
  facts: CommunityFact[];
  projected: { x: number; y: number };
};

export type RoadStatus = 'open' | 'blocked' | 'uncertain';

export type RoadSegment = {
  id: string;
  /** Source road for a clipped journey segment; never an independently editable road. */
  sourceRoadId?: string;
  name: [vi: string, en: string];
  scenarioRoadCode?: string;
  cls: 'primary' | 'secondary' | 'track';
  len: number;
  status: RoadStatus;
  /** Single hazard ID of early packets. Read links with `roadHazardIds`. */
  hz?: string;
  hazardIds?: string[];
  /** Derived from mapped landslide extents: the section is closed by one, or one may reach it. */
  landslide?: 'closure' | 'risk';
  /** Linked mapped extent; independent from incident observation IDs. */
  landslideAreaId?: string;
  /** Several mapped extents may affect the same continuous road section. */
  landslideAreaIds?: string[];
  note?: [vi: string, en: string];
  fromKm?: number;
  toKm?: number;
  points: Array<{ x: number; y: number }>;
};

export type HazardKind = 'landslide' | 'flood' | 'bridge' | 'crossing';

export type Hazard = {
  id: string;
  name: [vi: string, en: string];
  labelMode?: 'auto' | 'show' | 'hide';
  kind: HazardKind;
  observation: 'suspected' | 'reported';
  roadLinksNeedReview?: boolean;
  area?: number;
  src: [vi: string, en: string];
  detected: string;
  projected: { x: number; y: number };
};

export type ResponseSite = {
  id: string;
  kind: 'staging' | 'hlz';
  name: [vi: string, en: string];
  labelMode?: 'auto' | 'show' | 'hide';
  projected: { x: number; y: number };
  assessment: 'candidate' | 'assessed' | 'unavailable';
  observedAt: string;
  source: [vi: string, en: string];
};

export type IncidentEvidence = {
  id: string;
  hazardId: string;
  type: 'field-report' | 'image-analysis';
  observedAt: string;
  receivedAt: string;
  source: [vi: string, en: string];
  finding: [vi: string, en: string];
  limitation: [vi: string, en: string];
};

export type AnalysisArea = {
  id: string;
  name: [vi: string, en: string];
  points: Array<{ x: number; y: number }>;
  observedAt: string;
  source: [vi: string, en: string];
};

export type RoutingAssumptions = Record<RoadSegment['cls'], [minKmh: number, maxKmh: number]>;

export type FootPath = {
  points: Array<{ x: number; y: number }>;
  lengthM: number;
  maxGrade: number;
  ascentM: number;
  descentM: number;
  /** Peak 2D DEM terrain slope angle (degrees) encountered along the path. */
  maxSlopeDeg?: number;
  /** Distance (m) crossing DEM high landslide-risk slopes (> safe slope threshold). */
  hazardLengthM?: number;
};

export type ScenarioRoute = {
  /** Display-only extensions. Road segments and dispatch remain on the mapped network. */
  approaches?: Array<{ side: 'start' | 'end' | 'bridge' | 'terrain'; path?: FootPath | null }>;
  id: string;
  type: 'candidate' | 'direct';
  communityId: string;
  name: [vi: string, en: string];
  lengthKm: number;
  status: RoadStatus;
  segs: RoadSegment[];
  points: Array<{ x: number; y: number }>;
  eta?: { minMinutes: number; maxMinutes: number; mode: 'pickup' | 'foot' };
  /** A team is already travelling this route: its terrain path stays drawn even when a road
   * on it has since been closed, so the map never hides where the team is going. */
  committed?: boolean;
};

export type ScenarioRoutePair = {
  candidate: ScenarioRoute | null;
  direct: ScenarioRoute | null;
};

export type WorkspaceView = 'incident' | 'impact' | 'priority' | 'rescue';
export type DetailTab = 'decision' | 'evidence';
export type RoadFilter = 'all' | 'blocked' | 'uncertain';
export type ImpactTab = 'roads' | 'hazards';
export type CommunityFilter = 'all' | 'priority' | 'monitor';

export type ActiveDialog =
  | 'help'
  | 'fieldReports'
  | null
  | 'timeline'
  | 'data'
  | 'layers'
  | 'geodata'
  | 'alerts'
  | 'notificationCenter'
  | 'responseWork'
  | 'comparison'
  | 'evidence'
  | 'exportDecision';
