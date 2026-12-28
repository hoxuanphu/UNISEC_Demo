import { createContext, useContext, useSyncExternalStore } from 'react';
import type { WorkspaceRepositories } from './contracts';
import { createLocalRepositories } from './local';

const defaultRepositories = createLocalRepositories();

export const RepositoryContext = createContext<WorkspaceRepositories>(defaultRepositories);

export function useRepositories(): WorkspaceRepositories {
  return useContext(RepositoryContext);
}

export function useRepositoryConnection() {
  const { connection } = useRepositories();
  const status = useSyncExternalStore(connection.subscribe, connection.status);
  const sessionId = useSyncExternalStore(connection.subscribe, connection.sessionId);
  const lastSyncedAt = useSyncExternalStore(connection.subscribe, () => connection.lastSyncedAt?.() ?? null);
  return {
    mode: connection.mode,
    isDrill: connection.mode === 'drill',
    isApi: connection.mode === 'api',
    status,
    online: connection.mode === 'local' ? true : status === 'online',
    sessionId,
    lastSyncedAt
  };
}
