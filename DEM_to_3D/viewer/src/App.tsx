import { useScenarioRevision } from './features/access/useScenarioRevision';
import { useScenarioLabels } from './features/access/ScenarioLabels';
import { scenarioProperties } from './domain/response/scenarioProperties';
import type { ScenarioTargetType } from './domain/response/scenarioEdits';
import { useScenarioEdits } from './features/access/useScenarioEdits';
import { useDemoSession, type DemoIdentity } from './features/access/demoSession';
import { ApiSignIn } from './features/access/ApiSignIn';
import { DemoSignIn } from './features/access/DemoSignIn';
import { RepositoryProvider, resolveRepositoryMode } from './app/RepositoryProvider';
import { WorkspaceStartup } from './app/WorkspaceStartup';
import { GisReady } from './features/geodata/GisReady';
import { useWorkspaceInteraction } from './app/useWorkspaceInteraction';
import { useWorkspacePreferences } from './app/useWorkspacePreferences';
import { useTerrainWorkspace } from './features/terrain/useTerrainWorkspace';
import { workspaceConfiguration } from './data/workspaceConfiguration';
import { useRepositories } from './repositories/RepositoryContext';
import type { AuthRole, AuthSession, RepositoryMode } from './repositories/contracts';
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  CitizenShell,
  CoordinatorShell,
  GisShell,
  PublicAlertsShell,
  RescueTeamShell,
  resolveWorkspaceSurface
} from './app/shells';

const RouteFilmWorkspace = lazy(() =>
  import('./features/route-film/RouteFilmWorkspace').then((module) => ({ default: module.RouteFilmWorkspace }))
);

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

function incidentIdFromManifestUrl(manifestUrl: string | undefined): string | undefined {
  if (!manifestUrl) return undefined;
  const match = /^\/api\/v1\/incidents\/([a-zA-Z0-9._-]+)\/manifest$/.exec(manifestUrl);
  return match?.[1];
}

function resolveActiveAuthRole(session: AuthSession, incidentId: string): AuthRole {
  const membership = session.user.memberships.find((item) => item.incidentId === incidentId);
  if (membership) return membership.role;
  const incident = session.incidents.find((item) => item.id === incidentId);
  if (incident && incident.roles.length > 0) return incident.roles[0];
  return session.user.isAdmin ? 'admin' : 'resident';
}

export default function App(): JSX.Element {
  const preferences = useWorkspacePreferences();
  const search = window.location.search;
  const query = new URLSearchParams(search);
  const wantsOffline = query.get('offline') === '1';
  const urlIncidentId = query.get('incidentId') ?? undefined;
  const envApiBase = (import.meta.env.VITE_DEAR_API_BASE ?? '').trim();

  const [boot, setBoot] = useState<BootConfig | null>(() => (wantsOffline ? { mode: 'local', apiBaseUrl: '' } : null));

  useEffect(() => {
    if (wantsOffline) return;
    const controller = new AbortController();
    void workspaceConfiguration(controller.signal)
      .then((config) => {
        if (controller.signal.aborted) return;
        const apiBaseUrl = envApiBase || config.apiBaseUrl || '';
        const mode = resolveRepositoryMode(search, {
          offlineConfig: config.offline,
          dataSource: config.dataSource,
          apiBaseUrl,
          manifestUrl: config.manifestUrl
        });
        setBoot({
          mode,
          apiBaseUrl: mode === 'api' ? apiBaseUrl : '',
          incidentId: mode === 'api' ? incidentIdFromManifestUrl(config.manifestUrl) : undefined
        });
      })
      .catch(() => {
        // Stay in api mode when VITE_DEAR_API_BASE is configured; otherwise fall safe to local mode to avoid stray polling.
        if (!controller.signal.aborted) setBoot(resolveBootFallback(envApiBase));
      });
    return () => controller.abort();
  }, [wantsOffline, search, envApiBase]);

  if (boot === null) {
    return <p role="status">{preferences.locale === 'vi' ? 'Đang khởi tạo phiên…' : 'Initializing session…'}</p>;
  }

  const topSurface = resolveWorkspaceSurface({ mode: boot.mode, search, role: null });
  const content =
    topSurface === 'public' ? (
      <PublicAlertsShell locale={preferences.locale} />
    ) : topSurface === 'routes' ? (
      <Suspense fallback={<p role="status">{preferences.locale === 'vi' ? 'Đang mở bản đồ…' : 'Opening map…'}</p>}>
        <RouteFilmWorkspace
          theme={preferences.theme}
          locale={preferences.locale}
          onChangeLocale={preferences.setLocale}
        />
      </Suspense>
    ) : boot.mode === 'api' ? (
      <ApiResponseEntry preferences={preferences} apiBaseUrl={boot.apiBaseUrl} />
    ) : topSurface === 'gis' ? (
      <GisShell locale={preferences.locale} />
    ) : (
      <ResponseEntry preferences={preferences} mode={boot.mode} />
    );
  return (
    <RepositoryProvider mode={boot.mode} apiBaseUrl={boot.apiBaseUrl} incidentId={urlIncidentId ?? boot.incidentId}>
      {content}
    </RepositoryProvider>
  );
}

function ApiResponseEntry({
  preferences,
  apiBaseUrl
}: {
  preferences: ReturnType<typeof useWorkspacePreferences>;
  apiBaseUrl: string;
}): JSX.Element {
  const { auth } = useRepositories();
  if (!auth) {
    return (
      <p role="alert">
        {preferences.locale === 'vi' ? 'Chưa khởi tạo dịch vụ xác thực.' : 'Authentication repository unavailable.'}
      </p>
    );
  }
  return <ApiAuthGate preferences={preferences} apiBaseUrl={apiBaseUrl} auth={auth} />;
}

export function ApiAuthGate({
  preferences,
  apiBaseUrl,
  auth
}: {
  preferences: ReturnType<typeof useWorkspacePreferences>;
  apiBaseUrl: string;
  auth: NonNullable<ReturnType<typeof useRepositories>['auth']>;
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
    return <GisShell locale={preferences.locale} />;
  }
  const signOut = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    void auth.logout();
  };
  return (
    <ApiAuthenticatedWorkspace
      key={session.activeIncidentId}
      preferences={preferences}
      apiBaseUrl={apiBaseUrl}
      session={session}
      incidentId={session.activeIncidentId}
      onSignOut={signOut}
    />
  );
}

function ApiAuthenticatedWorkspace({
  preferences,
  apiBaseUrl,
  session,
  incidentId,
  onSignOut
}: {
  preferences: ReturnType<typeof useWorkspacePreferences>;
  apiBaseUrl: string;
  session: AuthSession;
  incidentId: string;
  onSignOut: () => void;
}): JSX.Element {
  const interaction = useWorkspaceInteraction();
  const authRole = resolveActiveAuthRole(session, incidentId);
  const surface = resolveWorkspaceSurface({
    mode: 'api',
    search: window.location.search,
    role: authRole
  });
  const tokenRef = useRef(session.accessToken);
  tokenRef.current = session.accessToken;
  const getAuthHeaders = useRef(() => ({ Authorization: `Bearer ${tokenRef.current}` })).current;
  const identity: DemoIdentity = {
    id: session.user.id,
    role: authRole === 'resident' ? 'resident' : 'manager',
    name: session.user.fullName || session.user.email,
    communityId: null
  };
  const runtime = useTerrainWorkspace({
    mapMode: surface === 'coordinator' ? interaction.mapMode : '2d',
    on3DUnavailable: interaction.recover2D,
    apiBaseUrl,
    manifestUrl: `/api/v1/incidents/${encodeURIComponent(incidentId)}/manifest`,
    getAuthHeaders
  });
  const labels = useScenarioLabels(runtime.packet);
  const edits = useScenarioEdits(labels.packet, identity);
  const packet = labels.packet;
  const published = useScenarioRevision(runtime.packet?.datasetVersion ?? '');
  const startup = (
    <WorkspaceStartup
      locale={preferences.locale}
      failed={runtime.startupError}
      failure={runtime.startupFailure}
      onRetry={runtime.retry}
    />
  );
  const emptyGisBootstrap = { records: [], failed: false };
  if (!runtime.packet || !packet || !edits.ready) return startup;
  if (surface === 'citizen')
    return (
      <CitizenShell
        key="citizen"
        onChangeLocale={preferences.setLocale}
        published={published.revision}
        locale={preferences.locale}
        identity={identity}
        onSignOut={onSignOut}
        runtime={{ ...runtime, packet }}
        gisBootstrap={emptyGisBootstrap}
        scenarioEdits={edits.edits}
      />
    );
  if (surface === 'team')
    return (
      <RescueTeamShell
        key="team"
        locale={preferences.locale}
        revision={published.revision}
        scenarioEdits={edits.edits}
        runtime={{ ...runtime, packet }}
        gisBootstrap={emptyGisBootstrap}
        onSignOut={onSignOut}
      />
    );
  const rename = async (type: ScenarioTargetType, id: string, names: [string, string]) => {
    const current = edits.packet ?? packet;
    const feature = (
      type === 'community'
        ? current.communities
        : type === 'road'
          ? current.roads
          : type === 'hazard'
            ? current.hazards
            : current.responseSites
    ).find((f) => f.id === id);
    if (!feature) return false;
    const before = scenarioProperties(feature);
    return edits.record({
      target: { type, id, name: names[0] },
      change: { kind: 'properties', from: before, to: { ...before, names } },
      note: 'Cập nhật tên hiển thị'
    });
  };
  return (
    <CoordinatorShell
      key="coordinator"
      revision={published.revision}
      onReportRevision={published.change}
      identity={identity}
      onSignOut={onSignOut}
      onRename={rename}
      scenarioEdits={edits}
      preferences={preferences}
      interaction={interaction}
      runtime={{ ...runtime, packet }}
      gisBootstrap={emptyGisBootstrap}
    />
  );
}

function ResponseEntry({
  preferences,
  mode
}: {
  preferences: ReturnType<typeof useWorkspacePreferences>;
  mode: RepositoryMode;
}): JSX.Element {
  const session = useDemoSession();
  const interaction = useWorkspaceInteraction();
  const surface = resolveWorkspaceSurface({
    mode,
    search: window.location.search,
    role: session.identity?.role ?? null
  });
  const switchRole = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    session.signOut();
  };
  const signIn: typeof session.signIn = (role, name, communityId) => {
    session.signIn(role, name, communityId);
  };
  const runtime = useTerrainWorkspace({
    // Only the coordination workspace shows 3D; residents, rescue teams and sign-in never fetch the mesh.
    mapMode: surface === 'coordinator' ? interaction.mapMode : '2d',
    on3DUnavailable: interaction.recover2D
  });
  const labels = useScenarioLabels(runtime.packet);
  const edits = useScenarioEdits(labels.packet, session.identity);
  const packet = labels.packet;
  const published = useScenarioRevision(runtime.packet?.datasetVersion ?? '');
  const startup = (
    <WorkspaceStartup
      locale={preferences.locale}
      failed={runtime.startupError}
      failure={runtime.startupFailure}
      onRetry={runtime.retry}
    />
  );
  if (!runtime.packet || !packet || !edits.ready) return startup;
  if (!session.identity || surface === 'signin')
    return (
      <DemoSignIn
        locale={preferences.locale}
        onChangeLocale={preferences.setLocale}
        communities={runtime.packet.communities}
        onSignIn={signIn}
      />
    );
  const identity = session.identity;
  if (surface === 'citizen')
    return (
      <GisReady key="citizen" prepared={runtime.fieldDataset} fallback={startup}>
        {(gisBootstrap) => (
          <CitizenShell
            onChangeLocale={preferences.setLocale}
            published={published.revision}
            locale={preferences.locale}
            identity={identity}
            onSignOut={switchRole}
            runtime={{ ...runtime, packet }}
            gisBootstrap={gisBootstrap}
            scenarioEdits={edits.edits}
          />
        )}
      </GisReady>
    );
  if (surface === 'team')
    return (
      <GisReady key="team" prepared={runtime.fieldDataset} fallback={startup}>
        {(gisBootstrap) => (
          <RescueTeamShell
            locale={preferences.locale}
            revision={published.revision}
            scenarioEdits={edits.edits}
            runtime={{ ...runtime, packet }}
            gisBootstrap={gisBootstrap}
          />
        )}
      </GisReady>
    );
  const rename = async (type: ScenarioTargetType, id: string, names: [string, string]) => {
    const current = edits.packet ?? packet;
    const feature = (
      type === 'community'
        ? current.communities
        : type === 'road'
          ? current.roads
          : type === 'hazard'
            ? current.hazards
            : current.responseSites
    ).find((f) => f.id === id);
    if (!feature) return false;
    const before = scenarioProperties(feature);
    return edits.record({
      target: { type, id, name: names[0] },
      change: { kind: 'properties', from: before, to: { ...before, names } },
      note: 'Cập nhật tên hiển thị'
    });
  };
  return (
    <GisReady key="coordinator" prepared={runtime.fieldDataset} fallback={startup}>
      {(gisBootstrap) => (
        <CoordinatorShell
          revision={published.revision}
          onReportRevision={published.change}
          identity={identity}
          onSignOut={switchRole}
          onRename={rename}
          scenarioEdits={edits}
          preferences={preferences}
          interaction={interaction}
          runtime={{ ...runtime, packet }}
          gisBootstrap={gisBootstrap}
        />
      )}
    </GisReady>
  );
}
