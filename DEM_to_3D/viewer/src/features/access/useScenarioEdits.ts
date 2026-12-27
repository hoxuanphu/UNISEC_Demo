import { useEffect, useMemo, useRef, useState } from 'react';
import type { IncidentPacket } from '../../data/incidentPacket';
import {
  applyScenarioEdits,
  editsFor,
  validEdit,
  type ScenarioChange,
  type ScenarioEdit
} from '../../domain/response/scenarioEdits';
import { roadHazardIds, roadsForHazard, sameLinks } from '../../domain/roads/roadHazards';
import {
  publishedGisKey,
  readPublishedGis,
  readPublishedGisAsync,
  subscribeGisSync,
  writePublishedEdits
} from '../geodata/publishedGis';
import type { DemoIdentity } from './demoSession';

export function useScenarioEdits(
  packet: IncidentPacket | null,
  identity: DemoIdentity | null,
  options: { draft?: boolean } = {}
) {
  const version = packet?.datasetVersion ?? '';
  const restore = (): ScenarioEdit[] => {
    try {
      const raw = options.draft ? [] : (readPublishedGis().scenarios[packet?.datasetVersion ?? ''] ?? []);
      return Array.isArray(raw) ? raw.filter(validEdit) : [];
    } catch {
      return [];
    }
  };
  // Restore before the first GIS render, so its draft baseline includes saved edits.
  const [edits, setEdits] = useState<ScenarioEdit[]>(restore);
  const currentEdits = useRef(edits);
  useEffect(() => {
    const restored = restore();
    currentEdits.current = restored;
    setEdits(restored);
  }, [version]);
  // Another tab may record edits too (via localStorage or IndexedDB BroadcastChannel); keep this tab's log current.
  useEffect(() => {
    if (options.draft) return;
    let active = true;
    const syncLegacy = (event: StorageEvent) => {
      if (event.key !== publishedGisKey) return;
      const restored = restore();
      currentEdits.current = restored;
      setEdits(restored);
    };
    const syncIdb = () => {
      void readPublishedGisAsync()
        .then((snapshot) => {
          if (!active) return;
          const raw = snapshot.scenarios[version] ?? [];
          const restored = Array.isArray(raw) ? raw.filter(validEdit) : [];
          currentEdits.current = restored;
          setEdits(restored);
        })
        .catch(() => undefined);
    };
    window.addEventListener('storage', syncLegacy);
    const unsubIdb = subscribeGisSync(syncIdb);
    syncIdb();
    return () => {
      active = false;
      window.removeEventListener('storage', syncLegacy);
      unsubIdb();
    };
  }, [version, options.draft]);
  const edited = useMemo(() => (packet ? applyScenarioEdits(packet, edits) : null), [packet, edits]);
  const persist = (next: ScenarioEdit[]) => {
    try {
      const written = options.draft ? next : writePublishedEdits(packet?.datasetVersion ?? '', next);
      currentEdits.current = written;
      setEdits(written);
      return true;
    } catch {
      return false;
    }
  };
  const record = (entry: Pick<ScenarioEdit, 'target' | 'change' | 'note' | 'reverts'>): boolean => {
    if (!identity || identity.role !== 'manager') return false;
    const edit: ScenarioEdit = {
      ...entry,
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      author: { id: identity.id, name: identity.name }
    };
    if (edit.change.kind === 'create' && edit.change.evidence) {
      edit.change = { ...edit.change, evidence: { ...edit.change.evidence, receivedAt: edit.at } };
    }
    if (!packet || !validEdit(edit)) return false;
    const current = applyScenarioEdits(packet, currentEdits.current);
    const collection =
      edit.target.type === 'hazard'
        ? current.hazards
        : edit.target.type === 'site'
          ? current.responseSites
          : edit.target.type === 'road'
            ? current.roads
            : current.communities;
    const exists = collection.some((f) => f.id === edit.target.id);
    if (edit.change.kind === 'create' ? exists : !exists) return false;
    if (edit.change.kind === 'links') {
      const candidates = edit.target.type === 'hazard' ? current.roads : current.hazards;
      const from =
        edit.target.type === 'hazard'
          ? roadsForHazard(current.roads, edit.target.id).map((r) => r.id)
          : roadHazardIds(current.roads.find((r) => r.id === edit.target.id)!);
      if (!sameLinks(from, edit.change.from) || !edit.change.to.every((id) => candidates.some((v) => v.id === id)))
        return false;
    }
    return persist([...currentEdits.current, edit]);
  };
  const revert = (id: string, note: string): boolean => {
    const original = currentEdits.current.find((edit) => edit.id === id);
    if (
      !original ||
      original.change.kind === 'rename' ||
      original.change.kind === 'create' ||
      editsFor(currentEdits.current, original.target.type, original.target.id).find((e) => e.change.kind !== 'rename')
        ?.id !== id
    )
      return false;
    const change: ScenarioChange =
      original.change.kind === 'move'
        ? {
            kind: 'move',
            from: original.change.to,
            to: original.change.from,
            fromAssessment: original.change.toAssessment,
            toAssessment: original.change.fromAssessment
          }
        : original.change.kind === 'properties'
          ? { kind: 'properties', from: original.change.to, to: original.change.from }
          : original.change.kind === 'links'
            ? { kind: 'links', from: original.change.to, to: original.change.from }
            : { kind: 'status', from: original.change.to, to: original.change.from };
    return record({ target: original.target, change, note, reverts: id });
  };
  const accept = (next: ScenarioEdit[]) => {
    currentEdits.current = next;
    setEdits(next);
  };
  return {
    packet: edited,
    edits,
    record,
    revert,
    accept,
    identity,
    draft: !!options.draft,
    canEdit: identity?.role === 'manager'
  };
}

export type ScenarioEdits = ReturnType<typeof useScenarioEdits>;
