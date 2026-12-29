import type { ScenarioEdit } from '../../domain/response/scenarioEdits';
import type { GeometryRecord } from '../../geo/vector/types';
import type { StrictMutationResult } from './types';

export type PublishedGisSnapshot = {
  schema: 'dear-gis/v2';
  version: number;
  records: GeometryRecord[];
  scenarios: Record<string, ScenarioEdit[]>;
  installedSources: string[];
};

export type GisPublishResult = StrictMutationResult | 'conflict';

export type GisDraftPublication = {
  datasetVersion: string;
  baseRecords: GeometryRecord[];
  baseEdits: ScenarioEdit[];
  records: GeometryRecord[];
  edits: ScenarioEdit[];
};

export interface GisLayerRepo {
  read(signal?: AbortSignal): Promise<PublishedGisSnapshot>;
  publishDraft(draft: GisDraftPublication): Promise<GisPublishResult>;
  saveRecords(records: GeometryRecord[], base?: GeometryRecord[]): Promise<GeometryRecord[]>;
  saveEdits(datasetVersion: string, edits: ScenarioEdit[]): Promise<ScenarioEdit[]>;
  subscribe(listener: () => void): () => void;
}

export interface LandslideRepo {
  list(datasetVersion: string): Promise<GeometryRecord[]>;
  save(datasetVersion: string, record: GeometryRecord, expectedVersion?: number): Promise<StrictMutationResult>;
  remove(datasetVersion: string, id: string, expectedVersion?: number): Promise<StrictMutationResult>;
}
