import { useMemo } from 'react';
import type { IncidentPacket } from '../../data/incidentPacket';
import type { ScenarioEdit } from '../../domain/response/scenarioEdits';
import { surveyConditionAreas } from '../../domain/roads/surveyRoadConditions';
import { useDrillSignals } from '../../features/field-reports';
import type { GisBootstrap } from '../../features/geodata/publishedGis';
import { useGeometrySession } from '../../features/geodata/useGeometrySession';
import { useIncidentWorkspace } from '../../features/incident/useIncidentWorkspace';
import { useResidentPresence } from '../../features/presence/residentPresence';
import { useLocalNetwork } from '../../features/routes/networkContext';
import { approachBarriers, collectReportedLandslidePoints } from '../../features/routes/useHouseholdApproach';
import type { useTerrainWorkspace } from '../../features/terrain/useTerrainWorkspace';
import { DrillMission } from '../../features/tracking/DrillMission';
import { rescueScope } from '../../features/tracking/rescueBase';
import { useRescueDispatch } from '../../features/tracking/useRescueDispatch';
import type { ScenarioRevision } from '../../features/access/useScenarioRevision';
import type { Locale } from '../../types/dear';

export type RescueTeamShellProps = {
  locale: Locale;
  revision: ScenarioRevision;
  scenarioEdits?: ScenarioEdit[];
  runtime: ReturnType<typeof useTerrainWorkspace> & { packet: IncidentPacket };
  gisBootstrap: GisBootstrap;
  onSignOut?: () => void;
};

/**
 * Lightweight rescue-team field shell for active drill and API missions.
 * Mounts only live dispatch state, road barriers and incoming field signals — never the coordinator chrome.
 */
export function RescueTeamShell({
  locale,
  revision,
  scenarioEdits,
  runtime,
  gisBootstrap,
  onSignOut
}: RescueTeamShellProps): JSX.Element {
  const { packet, manifest, fieldDataset } = runtime;
  const workspaceCrs = manifest?.crs ?? packet.crs;
  const localGis = useGeometrySession({ prepared: fieldDataset, bootstrap: gisBootstrap });
  const signals = useDrillSignals(packet.datasetVersion, localGis.records, true);
  const surveyAreas = useMemo(
    () => surveyConditionAreas(signals.records, workspaceCrs),
    [signals.records, workspaceCrs]
  );
  const snapshot = useIncidentWorkspace(packet, revision.applied, scenarioEdits, revision.at, surveyAreas);
  const localNetwork = useLocalNetwork(manifest?.roadNetwork?.url, signals.records, workspaceCrs);
  const network = localNetwork.network;
  const journeyRoads = useMemo(() => [...snapshot.roads, ...(network?.roads ?? [])], [snapshot.roads, network]);
  const { key: scope, bases } = useMemo(
    () => rescueScope(snapshot.responseSites, network, !!manifest?.roadNetwork, packet.datasetVersion),
    [snapshot.responseSites, network, manifest?.roadNetwork, packet.datasetVersion]
  );
  const presenceBounds = useMemo(
    () => ({ crs: workspaceCrs, aoiPoints: packet.aoi.points }),
    [workspaceCrs, packet.aoi.points]
  );
  const presence = useResidentPresence(manifest?.residentPresence, presenceBounds);
  const barriers = useMemo(
    () =>
      approachBarriers(
        network,
        signals.records,
        collectReportedLandslidePoints(snapshot.hazards, signals.records, presence?.clusters, workspaceCrs),
        workspaceCrs
      ),
    [network, signals.records, snapshot.hazards, presence, workspaceCrs]
  );
  const rescueDispatch = useRescueDispatch(scope, bases, barriers, journeyRoads, { crs: workspaceCrs });
  return (
    <>
      <DrillMission team locale={locale} mission={rescueDispatch} crs={workspaceCrs} />
      {onSignOut && (
        <button type="button" className="button" onClick={onSignOut}>
          {locale === 'vi' ? 'Đăng xuất' : 'Sign out'}
        </button>
      )}
    </>
  );
}
