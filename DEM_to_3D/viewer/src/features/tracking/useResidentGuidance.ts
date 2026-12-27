import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { LocalNetwork } from '../../data/localNetwork';
import { useRepositories } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore, type SaveResult } from '../../shared/storage/recordStore';
import { storageKeys } from '../../shared/storage/storageKeys';
import type { DispatchTarget } from './dispatchOrders';
import type { RescueBase } from './rescueBase';
import {
  guidanceRoute,
  initialGuidance,
  pausedGuidance,
  plannedGuidance,
  startedGuidance,
  unstartedGuidance,
  validGuidance,
  type ResidentGuidance
} from './residentGuidance';

const limit = 100;
const none: ResidentGuidance[] = [];
const decodeGuidance = (text: string) => {
  if (text.length > 1_000_000) throw new Error('Guidance limit');
  const raw: unknown = JSON.parse(text);
  return Array.isArray(raw) ? raw.filter(validGuidance).slice(-limit) : none;
};

/** Instructions per resident of one road network, shared by coordinator and resident windows. */
export const guidanceStore = (networkId: string) =>
  browserRecordStore<ResidentGuidance[]>({
    key: storageKeys.residentGuidance(networkId),
    empty: none,
    decode: decodeGuidance
  });
const latestFor = (entries: readonly ResidentGuidance[], recipientId: string | null) =>
  entries.filter((item) => item.recipientId === recipientId).at(-1) ?? null;

const emptyBases: readonly RescueBase[] = [];
export function useResidentGuidance(
  network: LocalNetwork | null,
  recipientId: string | null,
  bases: readonly RescueBase[] = emptyBases,
  options: { restartOnOpen?: boolean } = {}
) {
  const { ops } = useRepositories();
  const networkId = network?.source.sha256 ?? '';
  const store = useMemo(() => ops.guidance(networkId, decodeGuidance), [ops, networkId]);
  const { value: entries, loading } = useRecord(store);
  const seed = useMemo(
    () => (!loading && network && recipientId && bases.length ? initialGuidance(network, recipientId, bases) : null),
    [loading, network, recipientId, bases]
  );
  const savedEntry = latestFor(entries, recipientId);
  // The prepared instruction stays available when it cannot be saved.
  const entry = savedEntry ?? seed;
  useEffect(() => {
    if (!networkId || !seed || savedEntry) return;
    void store.update((current) => (latestFor(current, seed.recipientId) ? current : [...current, seed].slice(-limit)));
  }, [networkId, store, seed, savedEntry]);
  const route = useMemo(() => (network && entry ? guidanceRoute(network, entry) : null), [network, entry]);

  /** Changes the shown instruction only while it is still the resident's latest one. */
  const revise = useCallback(
    (id: string, change: (item: ResidentGuidance) => ResidentGuidance) =>
      store.update((current) => {
        const latest = latestFor(current, recipientId);
        if (latest?.id !== id) return null;
        const next = change(latest);
        return next === latest ? current : current.map((item) => (item === latest ? next : item));
      }),
    [store, recipientId]
  );

  const issue = async (
    target: DispatchTarget,
    destination: RescueBase | null,
    issuedBy: string,
    approvedRoadIds?: readonly string[]
  ): Promise<SaveResult> => {
    if (!network) return 'refused';
    const roads = approvedRoadIds ? network.roads.filter((road) => approvedRoadIds.includes(road.id)) : network.roads;
    const next = plannedGuidance(roads, target, destination, issuedBy);
    if (!next) return 'refused';
    return store.update((current) => [...current.filter((item) => item.recipientId !== target.id), next].slice(-limit));
  };
  const start = async (): Promise<SaveResult> =>
    entry && route ? revise(entry.id, (item) => startedGuidance(item, Date.now())) : 'refused';
  // The emergency report can still be submitted when a pause is not saved.
  const pause = () => {
    if (entry) void revise(entry.id, (item) => pausedGuidance(item, Date.now()));
  };
  const routeId = entry?.mode === 'route' ? entry.id : null;
  const restart = useCallback(
    async (): Promise<SaveResult> => (networkId && routeId ? revise(routeId, unstartedGuidance) : 'refused'),
    [networkId, routeId, revise]
  );

  const opened = useRef('');
  useEffect(() => {
    // Only the resident opening their screen restarts the assigned trip. Opening
    // another coordinator window must leave an ongoing trip untouched.
    if (!options.restartOnOpen || !networkId || !routeId || opened.current === networkId) return;
    opened.current = networkId;
    void restart().then((result) => {
      if (result !== 'saved') opened.current = '';
    });
  }, [networkId, routeId, options.restartOnOpen, restart]);
  return { entry, route, issue, start, pause, restart, loading };
}
