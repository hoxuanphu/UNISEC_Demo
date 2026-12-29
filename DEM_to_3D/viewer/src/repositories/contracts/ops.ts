import type {
  DispatchMode,
  DispatchOrder,
  DispatchOrderV2,
  DispatchPhaseV2,
  ResidentGuidance
} from '../../contracts/dispatch';
import type { WorkEntry } from '../../domain/response/responseWork';
import type { GeometryRecord } from '../../geo/vector/types';
import type { RecordStore } from './types';

export type ScenarioRevision = { applied: boolean; at: string | null };

export type DispatchMutationResult = 'saved' | 'conflict' | 'refused' | 'failed';

export type DispatchConflictInfo = {
  code?: string;
  currentVersion?: number;
  currentHazardRevision?: number;
};

export type DispatchLegInput = {
  sequenceNo: number;
  kind: 'road' | 'terrain';
  roadId: string | null;
  fromIndex: number;
  toIndex: number;
};

export type DispatchOptionInput = {
  baseId?: string | null;
  mode: DispatchMode;
  isPrimary?: boolean;
  direction?: 'outbound' | 'return';
  routeGeom: { type: 'LineString'; coordinates: number[][] };
  legs: DispatchLegInput[];
};

export type IssueDispatchV2Input = {
  idempotencyKey: string;
  expectedHazardRevision: number;
  teamId: string;
  baseId: string;
  targetRef: string;
  revisionId: string;
  networkVersion: string;
  mode?: DispatchMode;
  routeLabel?: [string, string] | string;
  gapM?: number;
  options: DispatchOptionInput[];
};

export type UpdateDispatchPhaseV2Input = {
  orderId: string;
  phase: DispatchPhaseV2;
  ifVersion: number;
  expectedHazardRevision: number;
  choiceId?: string | null;
  returnOptions?: DispatchOptionInput[];
  readyConfirmed?: boolean;
  confirmResumed?: boolean;
  reason?: string | null;
};

export type RecallDispatchV2Input = {
  orderId: string;
  ifVersion?: number;
  atBaseConfirmed?: boolean;
  reason?: string | null;
};

export type ResumeDispatchV2Input = {
  orderId: string;
  ifVersion: number;
  expectedHazardRevision: number;
  options: DispatchOptionInput[];
  reason?: string | null;
};

export interface ApiDispatchOperations {
  listV2?(signal?: AbortSignal): Promise<DispatchOrderV2[]>;
  issueV2?(input: IssueDispatchV2Input): Promise<DispatchMutationResult>;
  updatePhaseV2?(input: UpdateDispatchPhaseV2Input): Promise<DispatchMutationResult>;
  recallV2?(input: RecallDispatchV2Input): Promise<DispatchMutationResult>;
  resumeV2?(input: ResumeDispatchV2Input): Promise<DispatchMutationResult>;
  refresh?(signal?: AbortSignal): Promise<void>;
  lastSyncedAt?(): number | null;
  lastConflict?(): DispatchConflictInfo | null;
  lastHazardRevision?(): number | null;
}

export interface DispatchRepository extends ApiDispatchOperations {
  store(scope: string, decode: (text: string) => DispatchOrder | null): RecordStore<DispatchOrder | null>;
}

/** Operational records repository (`strict` fail-closed in Drill/API mode, local browser storage in Local mode). */
export interface OpsRepo {
  work(datasetVersion: string, decode: (text: string) => WorkEntry[]): RecordStore<WorkEntry[]>;
  /** Unbounded latest work-event per `taskId`, decoupled from the 500-event recent history window. */
  workLatest?(datasetVersion: string): RecordStore<Record<string, WorkEntry>>;
  scenarioRevision(datasetVersion: string, decode: (text: string) => ScenarioRevision): RecordStore<ScenarioRevision>;
  dispatch: DispatchRepository;
  guidance(networkId: string, decode: (text: string) => ResidentGuidance[]): RecordStore<ResidentGuidance[]>;
  signals(datasetVersion: string, decode: (text: string) => GeometryRecord[]): RecordStore<GeometryRecord[]>;
  pendingSos<T>(datasetVersion: string, ownerId: string, decode: (text: string) => T): RecordStore<T | null>;
  reset?(): void;
}
