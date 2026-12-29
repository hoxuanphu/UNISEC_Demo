import { useSyncExternalStore } from 'react';
import { ApiSignIn } from '../features/access/ApiSignIn';
import type { AuthRepo, AuthRole, AuthSession, RepositoryMode } from '../repositories/contracts';
import type { Locale } from '../types/dear';
import { resolveWorkspaceSurface } from './shells/resolveWorkspaceSurface';

export type BootConfig = {
  mode: RepositoryMode;
  apiBaseUrl: string;
  incidentId?: string;
};

/**
 * Determine fallback boot config when `/workspace-config.json` fails to load.
 * Stay in `api` mode when `VITE_DEAR_API_BASE` is set instead of failing open to demo `local` mode.
 */
export function resolveBootFallback(envApiBase: string): BootConfig {
  const trimmed = envApiBase.trim();
  if (trimmed) return { mode: 'api', apiBaseUrl: trimmed };
  return { mode: 'local', apiBaseUrl: '' };
}

export function resolveActiveAuthRole(session: AuthSession, incidentId: string): AuthRole {
  const membership = session.user.memberships.find((item) => item.incidentId === incidentId);
  if (membership) return membership.role;
  const incident = session.incidents.find((item) => item.id === incidentId);
  if (incident && incident.roles.length > 0) return incident.roles[0];
  return session.user.isAdmin ? 'admin' : 'resident';
}

export type ApiAuthGatePreferences = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
};

export function ApiAuthGate({
  preferences,
  apiBaseUrl,
  auth,
  renderGis,
  renderAuthenticated
}: {
  preferences: ApiAuthGatePreferences;
  apiBaseUrl: string;
  auth: AuthRepo;
  renderGis?: () => JSX.Element;
  renderAuthenticated?: (args: {
    session: AuthSession;
    incidentId: string;
    apiBaseUrl: string;
    onSignOut: () => void;
  }) => JSX.Element;
}): JSX.Element {
  const authState = useSyncExternalStore(auth.subscribe, auth.snapshot, auth.snapshot);
  const session = authState.session;
  if (!session || !session.activeIncidentId) {
    return <ApiSignIn locale={preferences.locale} onChangeLocale={preferences.setLocale} auth={auth} />;
  }
  const authRole = resolveActiveAuthRole(session, session.activeIncidentId);
  const topAuthSurface = resolveWorkspaceSurface({
    mode: 'api',
    search: window.location.search,
    role: authRole
  });
  if (topAuthSurface === 'gis') {
    return renderGis ? renderGis() : <div data-surface="gis" />;
  }
  const signOut = () => {
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    void auth.logout();
  };
  return renderAuthenticated ? (
    renderAuthenticated({
      session,
      incidentId: session.activeIncidentId,
      apiBaseUrl,
      onSignOut: signOut
    })
  ) : (
    <div data-surface="authenticated" />
  );
}
