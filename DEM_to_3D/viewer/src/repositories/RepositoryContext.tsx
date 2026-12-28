import { createContext, useContext, useSyncExternalStore } from 'react';
import type { WorkspaceRepositories } from './contracts';
import { createLocalRepositories } from './local';

const defaultRepositories = createLocalRepositories();

export const RepositoryContext = createContext<WorkspaceRepositories>(defaultRepositories);

export function useRepositories(): WorkspaceRepositories {
  return useContext(RepositoryContext);
}

/**
 * Return Bearer auth headers only for `/api/v1/` requests targeting the configured API origin
 * (or the current page origin when no separate `apiBaseUrl` is configured).
 */
export function apiAssetHeaders(
  auth: WorkspaceRepositories['auth'],
  url: string | undefined,
  configuredApiBaseUrl?: string
): HeadersInit | undefined {
  if (!auth || !url) return undefined;
  const pageOrigin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  let parsed: URL;
  try {
    parsed = new URL(url, pageOrigin);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.pathname.startsWith('/api/v1/')) {
    return undefined;
  }
  const effectiveBase = (configuredApiBaseUrl ?? auth.apiBaseUrl ?? '').trim();
  let allowedOrigin = pageOrigin;
  if (effectiveBase) {
    try {
      allowedOrigin = new URL(effectiveBase, pageOrigin).origin;
    } catch {
      return undefined;
    }
  }
  if (parsed.origin !== allowedOrigin) return undefined;
  const token = auth.snapshot().session?.accessToken;
  return token ? { Authorization: `Bearer ${token}` } : undefined;
}

export function useRepositoryConnection() {
  const { connection } = useRepositories();
  const status = useSyncExternalStore(connection.subscribe, connection.status, connection.status);
  const sessionId = useSyncExternalStore(connection.subscribe, connection.sessionId, connection.sessionId);
  const getLastSyncedAt = () => connection.lastSyncedAt?.() ?? null;
  const lastSyncedAt = useSyncExternalStore(connection.subscribe, getLastSyncedAt, getLastSyncedAt);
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
