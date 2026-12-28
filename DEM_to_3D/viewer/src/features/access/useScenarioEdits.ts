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
  readPublishedGisAsync,
  subscribeGisSync,
  writePublishedEditsAsync
} from '../geodata/publishedGis';
import { useRepositories } from '../../repositories/RepositoryContext';
import type { DemoIdentity } from './demoSession';

export function useScenarioEdits(
  packet: IncidentPacket | null,
  identity: DemoIdentity | null,
  options: { draft?: boolean } = {}
) {
  const { connection, gis } = useRepositories();
  const isApi = connection.mode === 'api';
  const version = packet?.datasetVersion ?? '';
  const [edits, setEdits] = useState<ScenarioEdit[]>([]);
  // Which dataset the log above was read for; workspaces wait for it, so a draft baseline includes saved edits.
  const [loadedVersion, setLoadedVersion] = useState<string | null>(null);
  const currentEdits = useRef(edits);
  const currentVersion = useRef(version);
  currentVersion.current = version;
  const apply = (next: ScenarioEdit[]) => {
    currentEdits.current = next;
    setEdits(next);
  };
  useEffect(() => {
    apply([]);
  }, [version]);
  // Another tab may record edits too (via localStorage or IndexedDB BroadcastChannel); keep this tab's log current.
  useEffect(() => {
    if (options.draft) return;
    if (isApi) {
      setLoadedVersion(version);
      return;
    }
    let active = true;
    const syncLegacy = (event: StorageEvent) => {
      if (event.key !== publishedGisKey) return;
      syncIdb();
    };
    const syncIdb = () => {
      void readPublishedGisAsync()
        .then((snapshot) => {
          if (!active) return;
          const raw = snapshot.scenarios[version] ?? [];
          apply(Array.isArray(raw) ? raw.filter(validEdit) : []);
        })
        // Unreadable storage starts from an empty log; saving then reports its own failure.
        .catch(() => undefined)
        .finally(() => {
          if (active) setLoadedVersion(version);
        });
    };
    window.addEventListener('storage', syncLegacy);
    const unsubIdb = subscribeGisSync(syncIdb);
    syncIdb();
    return () => {
      active = false;
      window.removeEventListener('storage', syncLegacy);
      unsubIdb();
    };
  }, [version, options.draft, isApi]);
  const edited = useMemo(() => (packet ? applyScenarioEdits(packet, edits) : null), [packet, edits]);
  /** Outside a draft an edit is shown, and reported as saved, only once persisted authoritatively. */
  const persist = async (next: ScenarioEdit[]): Promise<boolean> => {
    if (options.draft) {
      apply(next);
      return true;
    }
    if (isApi) {
      if (!gis) return false;
      try {
        const written = await gis.saveEdits(version, next);
        if (currentVersion.current === version) apply(written.filter(validEdit));
        return true;
      } catch {
        return false;
      }
    }
    try {
      const written = await writePublishedEditsAsync(version, next);
      if (currentVersion.current === version) apply(written.filter(validEdit));
      return true;
    } catch {
      return false;
    }
  };
  type Entry = Pick<ScenarioEdit, 'target' | 'change' | 'note' | 'reverts'>;
  // One at a time, so each edit is checked against the log that includes the previous one.
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  const record = (entry: Entry): Promise<boolean> => {
    if (options.draft) return recordNow(entry);
    const result = saving.current.then(() => recordNow(entry));
    saving.current = result;
    return result;
  };
  const recordNow = async (entry: Entry): Promise<boolean> => {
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
  const revert = async (id: string, note: string): Promise<boolean> => {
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
  return {
    packet: edited,
    edits,
    record,
    revert,
    accept: apply,
    ready: !!options.draft || loadedVersion === version,
    identity,
    draft: !!options.draft,
    canEdit: identity?.role === 'manager'
  };
}

export type ScenarioEdits = ReturnType<typeof useScenarioEdits>;
