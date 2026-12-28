import { useMemo, type ReactNode } from 'react';
import type { RepositoryMode, WorkspaceRepositories } from '../repositories/contracts';
import { createApiRepositories } from '../repositories/api';
import { createDrillRepositories } from '../repositories/drill';
import { createLocalRepositories } from '../repositories/local';
import { RepositoryContext } from '../repositories/RepositoryContext';

/**
 * Choose repository mode once at application bootstrap.
 * Offline packages (via `?offline=1` or `workspace-config.json` `offline: true`)
 * always remain strictly local with zero network polling.
 */
export function resolveRepositoryMode(
  search: string,
  options?: { offlineConfig?: boolean; dataSource?: 'prepared' | 'api'; apiBaseUrl?: string; manifestUrl?: string }
): RepositoryMode {
  const query = new URLSearchParams(search);
  if (options?.offlineConfig || query.get('offline') === '1') return 'local';
  // Allow localhost prepared-snapshot RAM drill (`serve_workspace.py --drill`) while never letting `?drill=1` bypass real `/api/v1/` deployments.
  if (query.get('drill') === '1' && !options?.apiBaseUrl?.trim() && options?.manifestUrl?.startsWith('/scenarios/')) {
    return 'drill';
  }
  if (options?.dataSource === 'api' || Boolean(options?.apiBaseUrl?.trim())) return 'api';
  return query.get('drill') === '1' ? 'drill' : 'local';
}

export function RepositoryProvider({
  mode,
  repositories,
  apiBaseUrl,
  incidentId,
  children
}: {
  mode?: RepositoryMode;
  repositories?: WorkspaceRepositories;
  apiBaseUrl?: string;
  incidentId?: string;
  children: ReactNode;
}): JSX.Element {
  const value = useMemo(() => {
    if (repositories) return repositories;
    const selected = mode ?? resolveRepositoryMode(typeof window === 'undefined' ? '' : window.location.search);
    if (selected === 'api')
      return createApiRepositories({ baseUrl: apiBaseUrl ?? '', incidentId, publicPollIntervalMs: 2000 });
    return selected === 'drill' ? createDrillRepositories() : createLocalRepositories();
  }, [mode, repositories, apiBaseUrl, incidentId]);

  return <RepositoryContext.Provider value={value}>{children}</RepositoryContext.Provider>;
}
