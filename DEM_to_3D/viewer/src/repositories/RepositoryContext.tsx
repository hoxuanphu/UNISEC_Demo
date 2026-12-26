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
  return {
    mode: connection.mode,
    isDrill: connection.mode === 'drill',
    status,
    online: connection.mode !== 'drill' || status === 'online',
    sessionId
  };
}
