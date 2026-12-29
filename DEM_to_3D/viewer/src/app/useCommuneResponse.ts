import { useEffect, useMemo, useRef, useState } from 'react';
import type { IncidentPacket } from '../data/incidentPacket';
import type { ScenarioManifest } from '../data/scenarioManifest';
import { landslideAreaOf } from '../domain/landslides/landslideAreas';
import type { IncidentWorkspaceSnapshot } from '../domain/response/deriveIncidentWorkspace';
import { responseWork, workState } from '../domain/response/responseWork';
import type { AnalysisLayer } from '../features/imagery/analysisImagery';
import { useResponseWork } from '../features/incident/useResponseWork';
import { observationOf } from '../features/observations/model';
import { latestOperationalReports } from '../features/observations/operationalReports';
import { communeVillages } from '../features/presence/communeSites';
import { assessHouseholdAccess } from '../features/presence/householdIsolation';
import { householdRescues } from '../features/presence/householdRescue';
import { householdStatuses, postEventCoverage } from '../features/presence/householdStatus';
import { householdWork } from '../features/presence/householdWork';
import { createRescueTrail } from '../features/presence/rescueCoverage';
import { useResidentPresence } from '../features/presence/residentPresence';
import { submissionOf } from '../features/access/submissions';
import { useLocalNetwork } from '../features/routes/networkContext';
import { rescueScope } from '../features/tracking/rescueBase';
import { mergeLocationFeeds, residentDeviceId } from '../features/tracking/residentLocation';
import { useDeviceFeed } from '../features/tracking/useDeviceFeed';
import { useRescueDispatch } from '../features/tracking/useRescueDispatch';
import { approachBarriers, collectReportedLandslidePoints } from '../features/routes/useHouseholdApproach';
import { useResidentGuidance } from '../features/tracking/useResidentGuidance';
import { useResidentLocation } from '../features/tracking/useResidentLocation';
import type { GeometryRecord } from '../geo/vector/types';

const householdPrefix = 'household:';
type Input = {
  packet: IncidentPacket;
  snapshot: IncidentWorkspaceSnapshot;
  manifest: ScenarioManifest | null;
  gisRecords: GeometryRecord[];
  imageryLayers: AnalysisLayer[];
  ready: boolean;
  /** An earlier assessment is on screen: live positions, alerts and huts are left out. */
  historical: boolean;
  reportApplied: boolean;
};

/**
 * Operational state of the commune around the incident: roads, huts, teams, instructions,
 * work and incoming requests. Selection, layers and tools stay in the workspace shell.
 */
export function useCommuneResponse({
  packet,
  snapshot,
  manifest,
  gisRecords,
  imageryLayers,
  ready,
  historical,
  reportApplied
}: Input) {
  const work = useResponseWork(packet.datasetVersion);
  const workspaceCrs = manifest?.crs ?? packet.crs;
  const localNetwork = useLocalNetwork(manifest?.roadNetwork?.url, gisRecords, workspaceCrs);
  const network = localNetwork.network;
  const { roads, responseSites, incident, surveyLinks } = snapshot;
  // Condition signs sit where a mapped extent touches the road, on the main road and the commune roads alike.
  const roadAreaLinks = useMemo(
    () => [...surveyLinks, ...(network?.conditions?.areaLinks ?? [])],
    [surveyLinks, network]
  );
  const journeyRoads = useMemo(() => [...roads, ...(network?.roads ?? [])], [roads, network]);
  // Teams muster at the scenario's assembly points on the commune roads.
  const { key: scope, bases } = useMemo(
    () => rescueScope(responseSites, network, !!manifest?.roadNetwork, packet.datasetVersion),
    [responseSites, network, manifest?.roadNetwork, packet.datasetVersion]
  );
  const guidance = useResidentGuidance(network, residentDeviceId, bases);

  // People the resident app still places at field huts, and whether any road out remains.
  const presenceBounds = useMemo(
    () => ({ crs: workspaceCrs, aoiPoints: packet.aoi.points }),
    [workspaceCrs, packet.aoi.points]
  );
  const presence = useResidentPresence(manifest?.residentPresence, presenceBounds);
  const barriers = useMemo(
    () =>
      approachBarriers(
        network,
        gisRecords,
        collectReportedLandslidePoints(snapshot.hazards, gisRecords, presence?.clusters, workspaceCrs),
        workspaceCrs
      ),
    [network, gisRecords, snapshot.hazards, presence, workspaceCrs]
  );
  const rescueDispatch = useRescueDispatch(scope, bases, barriers, journeyRoads, { crs: workspaceCrs });
  const households = useMemo(
    () =>
      !historical && scope && presence
        ? assessHouseholdAccess(network ?? { places: [], roads: [] }, presence.clusters, workspaceCrs)
        : [],
    [historical, scope, network, presence, workspaceCrs]
  );
  // Teams sent to the isolated huts move in the same feed as the other rescue and resident dots.
  const householdTeams = useMemo(
    () => (network ? householdRescues(network, households, bases) : []),
    [network, households, bases]
  );
  const householdMissions = useMemo(() => householdTeams.map((team) => team.plan), [householdTeams]);
  // Where each hut cluster stands: cut off, unverified, awaiting a team, or rescued.
  const imageryCoverage = useMemo(
    () => postEventCoverage(imageryLayers, incident.triggeredAt, incident.asOf),
    [imageryLayers, incident.triggeredAt, incident.asOf]
  );
  const dispatchedHouseholdIds = useMemo(() => {
    const order = rescueDispatch.order;
    return new Set(
      rescueDispatch.online &&
        rescueDispatch.busy &&
        order &&
        order.phase !== 'pending' &&
        !order.recalledAt &&
        order.target.id.startsWith(householdPrefix)
        ? [order.target.id.slice(householdPrefix.length)]
        : []
    );
  }, [rescueDispatch.busy, rescueDispatch.order, rescueDispatch.online]);
  const householdTeamIds = useMemo(
    () => new Set([...householdTeams.map((team) => team.householdId), ...dispatchedHouseholdIds]),
    [householdTeams, dispatchedHouseholdIds]
  );

  // Published landslide areas drawn on this road network; their road links can raise checks.
  const areaLinks = useMemo(
    () =>
      gisRecords.flatMap((record) => {
        const area = landslideAreaOf(record);
        return area && area.networkVersion === packet.datasetVersion
          ? area.roadLinks.map((link) => ({
              areaId: record.id,
              areaName: record.name,
              roadId: link.roadId,
              relation: link.relation
            }))
          : [];
      }),
    [gisRecords, packet.datasetVersion]
  );
  const evidenceWork = useMemo(
    () => responseWork(packet, snapshot, reportApplied, areaLinks),
    [packet, snapshot, reportApplied, areaLinks]
  );
  // People at field huts are relief or verification work alongside the evidence checks.
  const workTasks = useMemo(() => {
    const unassisted = historical
      ? []
      : householdStatuses(households, imageryCoverage, householdTeamIds, new Set(), dispatchedHouseholdIds);
    return [...householdWork(unassisted), ...evidenceWork].sort(
      (a, b) => a.priority - b.priority || a.id.localeCompare(b.id)
    );
  }, [households, imageryCoverage, householdTeamIds, dispatchedHouseholdIds, evidenceWork, historical]);
  const householdViews = useMemo(() => {
    if (historical) return [];
    const assisted = new Set(
      workTasks
        .filter(
          (task) =>
            task.id.startsWith(householdPrefix) && workState(task, work.entries, work.latestByTask).status === 'done'
        )
        .map((task) => task.id.slice(householdPrefix.length))
    );
    return householdStatuses(households, imageryCoverage, householdTeamIds, assisted, dispatchedHouseholdIds);
  }, [
    historical,
    households,
    imageryCoverage,
    householdTeamIds,
    dispatchedHouseholdIds,
    workTasks,
    work.entries,
    work.latestByTask
  ]);
  // Villages as reached from the commune's first assembly point, with the huts around each.
  const villages = useMemo(
    () => (network ? communeVillages(network, householdViews, bases[0]) : []),
    [network, householdViews, bases]
  );

  const operationalFeed = useDeviceFeed(
    journeyRoads,
    ready && !historical && !!network,
    network?.conditions?.areaLinks,
    householdMissions,
    bases
  );
  const residentFeed = useResidentLocation(historical ? null : network, bases, guidance);
  const deviceFeed = useMemo(
    () =>
      historical ? null : mergeLocationFeeds(mergeLocationFeeds(operationalFeed, residentFeed), rescueDispatch.feed),
    [operationalFeed, residentFeed, rescueDispatch.feed, historical]
  );
  // The ground rescue teams have covered this session, for the overview's fog of war.
  const [rescueTrail, setRescueTrail] = useState<ReturnType<typeof createRescueTrail> | null>(null);
  const trailMemory = useRef<{ dataset: string; trail: ReturnType<typeof createRescueTrail> } | null>(null);
  useEffect(() => {
    const previous = trailMemory.current;
    const trail = createRescueTrail(
      deviceFeed,
      previous?.dataset === packet.datasetVersion ? previous.trail.points() : []
    );
    trailMemory.current = { dataset: packet.datasetVersion, trail };
    setRescueTrail(trail);
    return trail.dispose;
  }, [deviceFeed, packet.datasetVersion]);

  const currentReports = useMemo(() => latestOperationalReports(gisRecords), [gisRecords]);
  const liveAlerts = useMemo(
    () =>
      historical
        ? []
        : currentReports.map((record) => {
            const submission = submissionOf(record)!;
            return {
              id: record.id,
              name: submission.authorName,
              at: submission.submittedAt,
              kind: observationOf(record)?.kind === 'help' ? ('help' as const) : ('proposal' as const)
            };
          }),
    [currentReports, historical]
  );

  return {
    work,
    workTasks,
    localNetwork,
    roadAreaLinks,
    journeyRoads,
    bases,
    guidance,
    rescueDispatch,
    presence,
    householdTeams,
    householdViews,
    villages,
    deviceFeed,
    rescueTrail,
    currentReports,
    liveAlerts
  };
}
