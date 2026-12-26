import type { DispatchOrder, ResidentGuidance } from '../../contracts/dispatch';
import type { WorkEntry } from '../../domain/response/responseWork';
import type { GeometryRecord } from '../../geo/vector/types';
import type { RecordStore } from './types';

export type ScenarioRevision = { applied: boolean; at: string | null };

export interface DispatchRepository {
  store(scope: string, decode: (text: string) => DispatchOrder | null): RecordStore<DispatchOrder | null>;
}

/** Operational records repository (`strict` fail-closed in Drill/API mode, local browser storage in Local mode). */
export interface OpsRepo {
  work(datasetVersion: string, decode: (text: string) => WorkEntry[]): RecordStore<WorkEntry[]>;
  scenarioRevision(datasetVersion: string, decode: (text: string) => ScenarioRevision): RecordStore<ScenarioRevision>;
  dispatch: DispatchRepository;
  guidance(networkId: string, decode: (text: string) => ResidentGuidance[]): RecordStore<ResidentGuidance[]>;
  signals(datasetVersion: string, decode: (text: string) => GeometryRecord[]): RecordStore<GeometryRecord[]>;
  pendingSos<T>(datasetVersion: string, ownerId: string, decode: (text: string) => T): RecordStore<T | null>;
}
