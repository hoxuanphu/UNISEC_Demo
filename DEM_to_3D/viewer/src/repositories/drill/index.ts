import type { DispatchOrder, ResidentGuidance } from '../../contracts/dispatch';
import type { WorkEntry } from '../../domain/response/responseWork';
import type { GeometryRecord } from '../../geo/vector/types';
import { storageKeys } from '../../shared/storage/storageKeys';
import {
  createMemoryRecordStore,
  type OpsRepo,
  type ScenarioRevision,
  type StorageLike,
  type WorkspaceRepositories
} from '../contracts';
import { createLocalMediaRepo } from '../local/mediaStore';
import { getDefaultDearDatabase, type DearLocalDatabase } from '../local/database';
import { createDrillClient, type DrillClientOptions } from './drillClient';
import { createDrillPublicAlertsRepo } from './publicAlerts';

export type DrillRepositoryOptions = DrillClientOptions & {
  publicEndpoint?: string;
  storage?: () => StorageLike;
  events?: () => EventTarget;
  db?: DearLocalDatabase;
};

const emptyWork: WorkEntry[] = [];
const emptyRevision: ScenarioRevision = { applied: false, at: null };
const emptyGuidance: ResidentGuidance[] = [];
const emptySignals: GeometryRecord[] = [];

/**
 * Multi-session localhost drill adapter.
 * Operational writes (dispatch, work, revision, guidance, signals) go strictly to the drill RAM server
 * and fail closed on offline or HTTP 409 without ever writing to localStorage.
 * Only resident `pendingSos` stays in browser-local storage until delivered to the active drill session.
 */
export function createDrillRepositories(options: DrillRepositoryOptions = {}): WorkspaceRepositories {
  const client = createDrillClient(options);
  const storage = options.storage ?? (() => localStorage);
  const events = options.events ?? (() => window);

  const ops: OpsRepo = {
    work: (datasetVersion, decode) =>
      client.recordStore<WorkEntry[]>(storageKeys.responseWork(datasetVersion), emptyWork, decode),
    scenarioRevision: (datasetVersion, decode) =>
      client.recordStore<ScenarioRevision>(storageKeys.scenarioRevision(datasetVersion), emptyRevision, decode),
    dispatch: {
      store: (scope, decode) => client.recordStore<DispatchOrder | null>(storageKeys.rescueOrder(scope), null, decode)
    },
    guidance: (networkId, decode) =>
      client.recordStore<ResidentGuidance[]>(storageKeys.residentGuidance(networkId), emptyGuidance, decode),
    signals: (datasetVersion, decode) =>
      client.recordStore<GeometryRecord[]>(storageKeys.signals(datasetVersion), emptySignals, decode),
    pendingSos: <T>(datasetVersion: string, ownerId: string, decode: (text: string) => T) =>
      createMemoryRecordStore<T | null>({
        key: storageKeys.pendingSOS(datasetVersion, ownerId),
        empty: null,
        decode,
        storage,
        events
      })
  };

  return {
    connection: client.connection,
    ops,
    media: createLocalMediaRepo(options.db ?? getDefaultDearDatabase()),
    publicAlerts: createDrillPublicAlertsRepo({
      endpoint: options.publicEndpoint,
      fetchImpl: options.fetchImpl,
      pollIntervalMs: options.pollIntervalMs
    })
  };
}
