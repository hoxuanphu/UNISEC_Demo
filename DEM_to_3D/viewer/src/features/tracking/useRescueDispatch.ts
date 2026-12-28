import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { applyDispatchPhase, recallDispatchOrder } from '../../domain/rescue/dispatchLifecycle';
import type { HybridBarrier } from '../../domain/roads/hybridRoutePlan';
import { useRepositories, useRepositoryConnection } from '../../repositories/RepositoryContext';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore, type SaveResult } from '../../shared/storage/recordStore';
import { storageKeys } from '../../shared/storage/storageKeys';
import type { RoadSegment } from '../../types/dear';
import type { DevicePosition, LocationFeed } from './deviceFeed';
import { dispatchBusy, dispatchPosition, restoreDispatch, type DispatchOrder } from './dispatchOrders';
import type { RescueBase } from './rescueBase';

const emptySubscribe = () => () => {};
const makeDispatchDecoder =
  (roads: RoadSegment[], bases: readonly RescueBase[], barriers: readonly HybridBarrier[]) => (text: string) => {
    if (text.length >= 1_000_000) throw new Error('Rescue order limit');
    const order = restoreDispatch(JSON.parse(text), roads, bases, barriers);
    if (!order) throw new Error('Route needs reassessment');
    return order;
  };

/** The current rescue order of one road network, shared by coordinator and resident windows. */
export const dispatchStore = (
  networkId: string,
  roads: RoadSegment[],
  bases: readonly RescueBase[],
  barriers: readonly HybridBarrier[] = []
) =>
  browserRecordStore<DispatchOrder | null>({
    key: storageKeys.rescueOrder(networkId),
    empty: null,
    decode: makeDispatchDecoder(roads, bases, barriers)
  });

export function useRescueDispatch(
  scope: string,
  bases: readonly RescueBase[],
  barriers: readonly HybridBarrier[],
  roads: RoadSegment[]
) {
  const { ops } = useRepositories();
  const { isDrill, isApi, online, lastSyncedAt } = useRepositoryConnection();
  const store = useMemo(
    () => ops.dispatch.store(scope, makeDispatchDecoder(roads, bases, barriers)),
    [ops, scope, roads, bases, barriers]
  );
  const { value: order, error: invalid } = useRecord(store);
  const feed = useMemo(() => {
    if (!scope || !order || !online) return null;
    const listeners = new Set<() => void>();
    let snapshot: DevicePosition[] = [];
    const update = () => {
      const point = dispatchPosition(order, roads, Date.now(), barriers);
      snapshot = point ? [point] : [];
      listeners.forEach((listener) => listener());
    };
    update();
    return {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      update
    };
  }, [scope, order, roads, barriers, online]);
  useEffect(() => {
    if (!feed) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) feed.update();
    }, 33);
    return () => clearInterval(timer);
  }, [feed]);

  const dispatchCustom = async (
    next: DispatchOrder | null,
    alternatives: DispatchOrder[] = []
  ): Promise<'ok' | 'busy' | 'no-route' | 'storage-error'> => {
    if (isApi && !online) return 'storage-error';
    if (!scope || !next) return 'no-route';
    const checked = restoreDispatch(
      isDrill ? { ...next, phase: 'pending', phaseAt: Date.now(), alternatives } : next,
      roads,
      bases,
      barriers
    );
    if (!checked || JSON.stringify(checked).length >= 1_000_000) return 'no-route';
    const saved = await store.update((latest) => (dispatchBusy(latest, roads, Date.now(), barriers) ? null : checked));
    if (saved === 'refused')
      return dispatchBusy(store.snapshot().value, roads, Date.now(), barriers) ? 'busy' : 'no-route';
    return saved === 'saved' && store.snapshot().value?.id === next.id ? 'ok' : 'storage-error';
  };
  const respond = (phase: NonNullable<DispatchOrder['phase']>, choiceId?: string) => {
    if (isApi && !online) return Promise.resolve('failed' as SaveResult);
    return store.update((latest) => {
      const now = Date.now();
      return applyDispatchPhase(latest, order?.id, order?.phase, phase, now, roads, bases, barriers, {
        choiceId,
        arrived: latest ? dispatchPosition(latest, roads, now, barriers)?.remainingM === 0 : false
      });
    });
  };
  /** Refused when another window has replaced the order shown here. */
  const recall = async (): Promise<SaveResult> => {
    if (isApi && !online) return 'failed';
    return order && !order.recalledAt
      ? store.update((latest) => recallDispatchOrder(latest, order.id, order.phase, Date.now()))
      : 'refused';
  };
  // Reread on every feed tick, so a recalled team becomes available as soon as it is back.
  const busy = useSyncExternalStore(feed?.subscribe ?? emptySubscribe, () =>
    scope ? dispatchBusy(order, roads, Date.now(), barriers) : false
  );
  const closeInvalid = () => (store.snapshot().error ? store.clear() : Promise.resolve('refused' as const));
  const conflict = isApi ? (ops.dispatch.lastConflict?.() ?? null) : null;
  const effectiveSyncedAt = isApi ? (ops.dispatch.lastSyncedAt?.() ?? lastSyncedAt) : lastSyncedAt;
  return {
    recall,
    order,
    respond,
    online,
    busy,
    feed: feed as LocationFeed | null,
    invalid,
    closeInvalid,
    dispatchCustom,
    lastSyncedAt: effectiveSyncedAt,
    conflict
  };
}
