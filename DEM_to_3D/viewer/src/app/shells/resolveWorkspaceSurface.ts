import type { AuthRole, RepositoryMode } from '../../repositories/contracts';
import type { DemoRole } from '../../features/access/demoSession';

export type WorkspaceSurface = 'public' | 'gis' | 'routes' | 'signin' | 'citizen' | 'team' | 'coordinator';

/**
 * Pure shell routing for the five DEAR role surfaces (plus route-film & sign-in entry).
 * Keeps public alerts and rescue-team drill surfaces isolated to drill/api mode while
 * leaving local and drill routing unchanged.
 */
export function resolveWorkspaceSurface({
  mode,
  search,
  role
}: {
  mode: RepositoryMode;
  search: string;
  role: DemoRole | AuthRole | null;
}): WorkspaceSurface {
  const query = new URLSearchParams(search);
  const workspace = query.get('workspace');
  if ((mode === 'drill' || mode === 'api') && workspace === 'public') return 'public';
  if (workspace === 'routes') return 'routes';
  if (workspace === 'geodata') return 'gis';
  if (!role) return 'signin';
  if (role === 'resident') return 'citizen';
  if (mode === 'api') {
    if (role === 'rescue_team') return 'team';
    return 'coordinator';
  }
  if (mode === 'drill' && workspace === 'team') return 'team';
  return 'coordinator';
}
