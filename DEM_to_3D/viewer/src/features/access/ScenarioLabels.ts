import { storageKeys } from '../../shared/storage/storageKeys';
import { useMemo } from 'react';
import type { ScenarioTargetType } from '../../domain/response/scenarioEdits';
import type { IncidentPacket } from '../../data/incidentPacket';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore } from '../../shared/storage/recordStore';

export type ScenarioLabels = {
  communities: Record<string, string>;
  roads: Record<string, [string, string]>;
};
const none: ScenarioLabels = { communities: {}, roads: {} };
/** Names saved before renaming joined the scenario edit log. Read only; new names are edits. */
const labelStore = (datasetVersion: string) =>
  browserRecordStore<ScenarioLabels>({
    key: storageKeys.legacyScenarioLabels(datasetVersion),
    empty: none,
    decode: (text) => {
      const raw = JSON.parse(text) as ScenarioLabels | null;
      return raw?.communities && raw.roads ? raw : none;
    }
  });

export function withScenarioLabels(packet: IncidentPacket, labels: ScenarioLabels): IncidentPacket {
  const roadName = (names: unknown): names is [string, string] =>
    Array.isArray(names) && names.length === 2 && names.every((name) => typeof name === 'string');
  return {
    ...packet,
    communities: packet.communities.map((community) => {
      const name: unknown = labels.communities[community.id];
      return { ...community, name: typeof name === 'string' ? name.slice(0, 160) : community.name };
    }),
    roads: packet.roads.map((road) => {
      const name: unknown = labels.roads[road.id];
      return { ...road, name: roadName(name) ? name : road.name };
    })
  };
}

export function useScenarioLabels(packet: IncidentPacket | null) {
  const store = useMemo(() => labelStore(packet?.datasetVersion ?? ''), [packet?.datasetVersion]);
  const { value: labels } = useRecord(store);
  const edited = useMemo(() => packet && withScenarioLabels(packet, labels), [packet, labels]);
  return { packet: edited };
}

export type RenameScenario = (type: ScenarioTargetType, id: string, names: [string, string]) => Promise<boolean>;
