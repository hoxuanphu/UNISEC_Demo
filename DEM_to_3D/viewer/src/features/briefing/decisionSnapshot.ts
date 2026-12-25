import type { IncidentPacket } from '../../data/incidentPacket';
import type { Community, Hazard, IncidentEvidence, ResponseSite, RoadSegment, ScenarioRoute } from '../../types/dear';
import type { ResponseAssessment } from '../../domain/response/responseAssessment';
import type { ScenarioManifest } from '../../data/scenarioManifest';
import { routingPolicy } from '../../domain/roads/networkRouting';

export type DecisionSnapshot = ReturnType<typeof createDecisionSnapshot>;

/** Capture one coherent revision, independent of subsequent workspace changes. */
export function createDecisionSnapshot(input: {
  packet: IncidentPacket;
  updated: boolean;
  community: Community;
  assessment: ResponseAssessment;
  route: ScenarioRoute | null;
  roads: RoadSegment[];
  hazards: Hazard[];
  evidence: IncidentEvidence[];
  communities: Community[];
  terrainAssets?: ScenarioManifest['terrain'];
  /** Sites after manual edits; the packet holds only the prepared positions. */
  responseSites?: ResponseSite[];
  /** Time of the latest manual edit included in this snapshot. */
  manualUpdatedAt?: string;
}) {
  const { packet, updated, community, assessment, route, roads, hazards, evidence } = input;
  return structuredClone({
    format: 'dear-decision-v1' as const,
    incidentId: packet.incident.id,
    datasetVersion: packet.datasetVersion,
    dataKind: packet.dataKind,
    reviewStatus: packet.reviewStatus,
    asOf: updated ? packet.incident.asOfUpdated : packet.incident.asOf,
    appliedReportIds: updated ? [packet.report.id] : [],
    manualUpdatedAt: input.manualUpdatedAt ?? null,
    crs: packet.crs,
    community,
    assessment,
    route,
    roads,
    hazards,
    evidence,
    aoi: packet.aoi,
    communities: input.communities,
    responseSites: input.responseSites ?? packet.responseSites,
    routingAssumptions: packet.routingAssumptions,
    routingMethod: {
      ...routingPolicy,
      candidateCalculation: 'exclude-blocked-edges',
      inspectionGeometry: 'retain-known-routes-even-if-blocked'
    },
    terrainAssets: input.terrainAssets,
    sources: packet.incident.sources.map((source) => ({
      ...source,
      observedAt: updated && source.observedAtUpdated ? source.observedAtUpdated : source.observedAt
    }))
  });
}

export function snapshotFilename(snapshot: DecisionSnapshot): string {
  return `${snapshot.incidentId}_${snapshot.community.id}_${snapshot.route?.id ?? 'no-route'}_${snapshot.asOf.replace(/[^0-9]/g, '').slice(0, 14)}`;
}

export { downloadBlob } from '../../shared/downloadBlob';
