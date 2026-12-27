import { useMemo, type ReactNode } from 'react';
import type { RepositoryMode, WorkspaceRepositories } from '../repositories/contracts';
import { createDrillRepositories } from '../repositories/drill';
import { createLocalRepositories } from '../repositories/local';
import { RepositoryContext } from '../repositories/RepositoryContext';

/**
 * Choose repository mode once at application bootstrap.
 * Offline packages (via `?offline=1` or `workspace-config.json` `offline: true`) and non-drill URLs
 * always remain strictly local with zero network polling.
 */
export function resolveRepositoryMode(search: string, options?: { offlineConfig?: boolean }): RepositoryMode {
  if (options?.offlineConfig) return 'local';
  const query = new URLSearchParams(search);
  return query.get('drill') === '1' && query.get('offline') !== '1' ? 'drill' : 'local';
}

export function RepositoryProvider({
  mode,
  repositories,
  children
}: {
  mode?: RepositoryMode;
  repositories?: WorkspaceRepositories;
  children: ReactNode;
}): JSX.Element {
  const value = useMemo(() => {
    if (repositories) return repositories;
    const selected = mode ?? resolveRepositoryMode(typeof window === 'undefined' ? '' : window.location.search);
    return selected === 'drill' ? createDrillRepositories() : createLocalRepositories();
  }, [mode, repositories]);

  return <RepositoryContext.Provider value={value}>{children}</RepositoryContext.Provider>;
}
