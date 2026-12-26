import { useMemo } from 'react';
import type { ScenarioRevision } from '../../repositories/contracts';
import { useRepositories } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore } from '../../shared/storage/recordStore';
import { storageKeys } from '../../shared/storage/storageKeys';

export type { ScenarioRevision };
const initial: ScenarioRevision = { applied: false, at: null };

export function readScenarioRevision(value: string | null): ScenarioRevision {
  try {
    const parsed: unknown = JSON.parse(value ?? 'null');
    if (
      parsed &&
      typeof parsed === 'object' &&
      'applied' in parsed &&
      typeof parsed.applied === 'boolean' &&
      'at' in parsed &&
      (parsed.at === null || (typeof parsed.at === 'string' && Number.isFinite(Date.parse(parsed.at))))
    ) {
      return { applied: parsed.applied, at: parsed.at };
    }
  } catch {
    /* Invalid storage is not a valid scenario update. */
  }
  return initial;
}

export const scenarioRevisionStore = (datasetVersion: string) =>
  browserRecordStore<ScenarioRevision>({
    key: storageKeys.scenarioRevision(datasetVersion),
    empty: initial,
    // The current demo session remains usable when the revision cannot be saved.
    keepUnsaved: true,
    decode: readScenarioRevision
  });

export function useScenarioRevision(datasetVersion: string) {
  const { ops } = useRepositories();
  const store = useMemo(() => ops.scenarioRevision(datasetVersion, readScenarioRevision), [ops, datasetVersion]);
  const { value: revision } = useRecord(store);
  const change = (applied: boolean) => {
    void store.update((latest) => ({ applied, at: applied ? (latest.at ?? new Date().toISOString()) : null }));
  };
  return { revision, change };
}
