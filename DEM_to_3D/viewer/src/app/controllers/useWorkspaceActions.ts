import { useCallback } from 'react';
import type { IncidentPacket } from '../../data/incidentPacket';
import { deriveIncidentWorkspace, type IncidentWorkspaceSnapshot } from '../../domain/response/deriveIncidentWorkspace';
import { scenarioProperties } from '../../domain/response/scenarioProperties';
import type { ScenarioEdits } from '../../features/access/useScenarioEdits';
import { createDecisionSnapshot, type DecisionSnapshot } from '../../features/briefing/decisionSnapshot';
import type { Locale } from '../../types/dear';
import type { ScenarioManifest } from '../../data/scenarioManifest';
import type { MapTerrain } from '../../types/terrain';
import type { Community, ScenarioRoute } from '../../types/dear';
import type { surveyConditionAreas } from '../../domain/roads/surveyRoadConditions';

type Input = {
  packet: IncidentPacket;
  snapshot: IncidentWorkspaceSnapshot;
  locale: Locale;
  updated: boolean;
  historical: boolean;
  reportApplied: boolean;
  appliedAt: string | null;
  surveyAreas: ReturnType<typeof surveyConditionAreas>;
  scenarioEdits?: ScenarioEdits;
  defaultTerrain: MapTerrain | null;
  manifest: ScenarioManifest | null;
  onReportRevision: (applied: boolean) => void;
  setHistorical: (value: boolean) => void;
  setActiveDialog: (dialog: import('../workspaceInteraction').WorkspaceDialog) => void;
  setDecisionSnapshot: (snapshot: DecisionSnapshot | null) => void;
  resetTools: () => void;
  showToast: (text: [string, string]) => void;
};

/**
 * Operational coordinator actions: road/hazard verification, edit revert,
 * report revision application and decision briefing snapshot export.
 */
export function useWorkspaceActions({
  packet,
  snapshot,
  locale,
  updated,
  historical,
  reportApplied,
  appliedAt,
  surveyAreas,
  scenarioEdits,
  defaultTerrain,
  manifest,
  onReportRevision,
  setHistorical,
  setActiveDialog,
  setDecisionSnapshot,
  resetTools,
  showToast
}: Input) {
  const revertRoadStatus = useCallback(
    async (edits: ScenarioEdits, id: string): Promise<boolean> => {
      const edit = edits.edits.find((item) => item.id === id);
      if (edit?.change.kind !== 'status') return false;
      const current = snapshot.roads.find((road) => road.id === edit.target.id)?.status;
      const previous = deriveIncidentWorkspace(
        packet,
        updated,
        edits.edits.filter((item) => item.id !== id),
        appliedAt,
        surveyAreas
      ).roads.find((road) => road.id === edit.target.id)?.status;
      if (!current || !previous || current === previous) return false;
      return edits.record({
        target: edit.target,
        change: { kind: 'status', from: current, to: previous },
        note: locale === 'vi' ? 'Hoàn tác thay đổi trước' : 'Undo previous change',
        reverts: id
      });
    },
    [snapshot.roads, packet, updated, appliedAt, surveyAreas, locale]
  );

  const handleSimulateUpdate = useCallback(() => {
    if (reportApplied && !historical) return;
    resetTools();
    onReportRevision(true);
    setHistorical(false);
    setActiveDialog(null);
    showToast(['Đã cập nhật bản đồ', 'Map updated']);
  }, [showToast, reportApplied, historical, resetTools, onReportRevision, setHistorical, setActiveDialog]);

  const openDecisionExport = useCallback(
    (selectedCommunity: Community | null, activeRoute: ScenarioRoute | null) => {
      if (!selectedCommunity) return;
      setDecisionSnapshot(
        createDecisionSnapshot({
          packet,
          updated,
          community: selectedCommunity,
          assessment: snapshot.assessments.get(selectedCommunity.id)!,
          route: activeRoute,
          roads: snapshot.roads,
          hazards: snapshot.hazards,
          evidence: snapshot.evidence,
          communities: snapshot.communities,
          responseSites: snapshot.responseSites,
          manualUpdatedAt: snapshot.manualUpdatedAt,
          terrainAssets: defaultTerrain ? manifest?.terrain : undefined
        })
      );
      setActiveDialog('exportDecision');
    },
    [packet, updated, snapshot, defaultTerrain, manifest, setDecisionSnapshot, setActiveDialog]
  );

  const verifyRoad =
    !historical && scenarioEdits?.canEdit
      ? async (roadId: string, status: 'open' | 'blocked', note: string) => {
          const road = snapshot.roads.find((item) => item.id === roadId);
          return (
            !!road &&
            scenarioEdits.record({
              target: { type: 'road', id: road.id, name: road.name[0] },
              change: { kind: 'status', from: road.status, to: status },
              note
            })
          );
        }
      : undefined;

  const verifyHazard =
    !historical && scenarioEdits?.canEdit
      ? async (hazardId: string, confirmed: boolean, note: string) => {
          // "Not found" is recorded in the work log only; the hazard keeps its suspected status.
          if (!confirmed) return true;
          const hazard = snapshot.hazards.find((item) => item.id === hazardId);
          if (!hazard) return false;
          const from = scenarioProperties(hazard);
          return scenarioEdits.record({
            target: { type: 'hazard', id: hazard.id, name: hazard.name[0] },
            change: { kind: 'properties', from, to: { ...from, observation: 'reported' } },
            note
          });
        }
      : undefined;

  return {
    revertRoadStatus,
    handleSimulateUpdate,
    openDecisionExport,
    verifyRoad,
    verifyHazard
  };
}
