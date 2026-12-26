import type { DispatchOrder, ResidentGuidance } from '../../contracts/dispatch';
import type { WorkEntry } from '../../domain/response/responseWork';
import type { GeometryRecord } from '../../geo/vector/types';
import { storageKeys } from '../../shared/storage/storageKeys';
import {
  createMemoryRecordStore,
  type OpsRepo,
  type PublicAlertsRepo,
  type PublicAlertsSnapshot,
  type RepositoryConnection,
  type ScenarioRevision,
  type StorageLike,
  type WorkspaceRepositories
} from '../contracts';

import { createLocalMediaRepo } from './mediaStore';
import { getDefaultDearDatabase, type DearLocalDatabase } from './database';

export type LocalRepositoryOptions = {
  storage?: () => StorageLike;
  events?: () => EventTarget;
  db?: DearLocalDatabase;
};

const emptyWork: WorkEntry[] = [];
const emptyRevision: ScenarioRevision = { applied: false, at: null };
const emptyGuidance: ResidentGuidance[] = [];
const emptySignals: GeometryRecord[] = [];
const noop = () => () => {};

function createLocalPublicAlertsRepo(): PublicAlertsRepo {
  const state: PublicAlertsSnapshot = { summary: { requests: 0, warnings: [] }, online: true };
  return {
    snapshot: () => state,
    subscribe: noop,
    async refresh() {
      return state.summary;
    }
  };
}

/**
 * Browser-local repository adapter for static Vercel demo and offline package mode.
 * Never initiates network polling or calls `/api/drill` endpoints.
 */
export function createLocalRepositories(options: LocalRepositoryOptions = {}): WorkspaceRepositories {
  const storage = options.storage ?? (() => localStorage);
  const events = options.events ?? (() => window);

  const connection: RepositoryConnection = {
    mode: 'local',
    status: () => 'online',
    sessionId: () => '',
    subscribe: noop
  };

  const ops: OpsRepo = {
    work: (datasetVersion, decode) =>
      createMemoryRecordStore<WorkEntry[]>({
        key: storageKeys.responseWork(datasetVersion),
        empty: emptyWork,
        keepUnsaved: true,
        decode,
        storage,
        events
      }),
    scenarioRevision: (datasetVersion, decode) =>
      createMemoryRecordStore<ScenarioRevision>({
        key: storageKeys.scenarioRevision(datasetVersion),
        empty: emptyRevision,
        keepUnsaved: true,
        decode,
        storage,
        events
      }),
    dispatch: {
      store: (scope, decode) =>
        createMemoryRecordStore<DispatchOrder | null>({
          key: storageKeys.rescueOrder(scope),
          empty: null,
          decode,
          storage,
          events
        })
    },
    guidance: (networkId, decode) =>
      createMemoryRecordStore<ResidentGuidance[]>({
        key: storageKeys.residentGuidance(networkId),
        empty: emptyGuidance,
        decode,
        storage,
        events
      }),
    signals: (datasetVersion, decode) =>
      createMemoryRecordStore<GeometryRecord[]>({
        key: storageKeys.signals(datasetVersion),
        empty: emptySignals,
        decode,
        storage,
        events
      }),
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
    connection,
    ops,
    publicAlerts: createLocalPublicAlertsRepo(),
    media: createLocalMediaRepo(options.db ?? getDefaultDearDatabase())
  };
}
