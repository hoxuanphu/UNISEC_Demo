import { useScenarioRevision } from './features/access/useScenarioRevision';
import { useScenarioLabels } from './features/access/ScenarioLabels';
import { scenarioProperties } from './domain/response/scenarioProperties';
import type { ScenarioTargetType } from './domain/response/scenarioEdits';
import { useScenarioEdits } from './features/access/useScenarioEdits';
import { useDemoSession } from './features/access/demoSession';
import { DemoSignIn } from './features/access/DemoSignIn';
import { RepositoryProvider, resolveRepositoryMode } from './app/RepositoryProvider';
import { WorkspaceStartup } from './app/WorkspaceStartup';
import { useWorkspaceInteraction } from './app/useWorkspaceInteraction';
import { useWorkspacePreferences } from './app/useWorkspacePreferences';
import { useTerrainWorkspace } from './features/terrain/useTerrainWorkspace';
import { workspaceConfiguration } from './data/workspaceConfiguration';
import { lazy, Suspense, useEffect, useState } from 'react';
import {
  CitizenShell,
  CoordinatorShell,
  GisShell,
  PublicAlertsShell,
  RescueTeamShell,
  resolveWorkspaceSurface
} from './app/shells';
import type { RepositoryMode } from './repositories/contracts';

const RouteFilmWorkspace = lazy(() =>
  import('./features/route-film/RouteFilmWorkspace').then((module) => ({ default: module.RouteFilmWorkspace }))
);

export default function App(): JSX.Element {
  const preferences = useWorkspacePreferences();
  const search = window.location.search;
  const wantsDrill = resolveRepositoryMode(search) === 'drill';
  const [mode, setMode] = useState<RepositoryMode | null>(() => (wantsDrill ? null : 'local'));

  useEffect(() => {
    if (!wantsDrill) return;
    const controller = new AbortController();
    void workspaceConfiguration(controller.signal)
      .then((config) => {
        if (!controller.signal.aborted) {
          setMode(resolveRepositoryMode(search, { offlineConfig: config.offline }));
        }
      })
      .catch(() => {
        // Fail safe to local mode if workspace config cannot be verified, avoiding stray Drill polling.
        if (!controller.signal.aborted) setMode('local');
      });
    return () => controller.abort();
  }, [wantsDrill, search]);

  if (mode === null) {
    return <p role="status">{preferences.locale === 'vi' ? 'Đang khởi tạo phiên…' : 'Initializing session…'}</p>;
  }

  const topSurface = resolveWorkspaceSurface({ mode, search, role: null });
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
    ) : topSurface === 'gis' ? (
      <GisShell locale={preferences.locale} />
    ) : (
      <ResponseEntry preferences={preferences} mode={mode} />
    );
  return <RepositoryProvider mode={mode}>{content}</RepositoryProvider>;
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
  if (!runtime.packet || !packet)
    return (
      <WorkspaceStartup
        locale={preferences.locale}
        failed={runtime.startupError}
        failure={runtime.startupFailure}
        onRetry={runtime.retry}
      />
    );
  if (!session.identity || surface === 'signin')
    return (
      <DemoSignIn
        locale={preferences.locale}
        onChangeLocale={preferences.setLocale}
        communities={runtime.packet.communities}
        onSignIn={signIn}
      />
    );
  if (surface === 'citizen')
    return (
      <CitizenShell
        onChangeLocale={preferences.setLocale}
        published={published.revision}
        locale={preferences.locale}
        identity={session.identity}
        onSignOut={switchRole}
        runtime={{ ...runtime, packet }}
        scenarioEdits={edits.edits}
      />
    );
  if (surface === 'team')
    return (
      <RescueTeamShell
        locale={preferences.locale}
        revision={published.revision}
        scenarioEdits={edits.edits}
        runtime={{ ...runtime, packet }}
      />
    );
  const rename = (type: ScenarioTargetType, id: string, names: [string, string]) => {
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
      revision={published.revision}
      onReportRevision={published.change}
      identity={session.identity}
      onSignOut={switchRole}
      onRename={rename}
      scenarioEdits={edits}
      preferences={preferences}
      interaction={interaction}
      runtime={{ ...runtime, packet }}
    />
  );
}
