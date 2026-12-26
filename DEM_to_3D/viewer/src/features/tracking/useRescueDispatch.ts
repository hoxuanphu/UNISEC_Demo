import { drillEnabled, drillStatus, subscribeDrill } from '../../shared/storage/drillStore';
import { storageKeys } from '../../shared/storage/storageKeys';
import type { HybridBarrier } from '../../domain/roads/hybridRoutePlan';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { RoadSegment } from '../../types/dear';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore, type SaveResult } from '../../shared/storage/recordStore';
import type { RescueBase } from './rescueBase';
import type { DevicePosition, LocationFeed } from './deviceFeed';
import { dispatchBusy, dispatchPosition, restoreDispatch, type DispatchOrder } from './dispatchOrders';

const emptySubscribe = () => () => {};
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
    decode: (text) => {
      if (text.length >= 1_000_000) throw new Error('Rescue order limit');
      const order = restoreDispatch(JSON.parse(text), roads, bases, barriers);
      if (!order) throw new Error('Route needs reassessment');
      return order;
    }
  });

export function useRescueDispatch(
  scope: string,
  bases: readonly RescueBase[],
  barriers: readonly HybridBarrier[],
  roads: RoadSegment[]
) {
  const store = useMemo(() => dispatchStore(scope, roads, bases, barriers), [scope, roads, bases, barriers]);
  const { value: order, error: invalid } = useRecord(store);
  const online = useSyncExternalStore(subscribeDrill, drillStatus) === 'online' || !drillEnabled;
  const feed = useMemo(() => {
    if (!scope || !order || !online) return null;
    const listeners = new Set<() => void>();
    let snapshot: DevicePosition[] = [];
    const update = () => {
      const point = dispatchPosition(order, roads, Date.now());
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
  }, [scope, order, roads, online]);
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
    if (!scope || !next) return 'no-route';
    const checked = restoreDispatch(
      drillEnabled ? { ...next, phase: 'pending', phaseAt: Date.now(), alternatives } : next,
      roads,
      bases,
      barriers
    );
    if (!checked || JSON.stringify(checked).length >= 1_000_000) return 'no-route';
    const saved = await store.update((latest) => (dispatchBusy(latest, roads, Date.now()) ? null : checked));
    if (saved === 'refused') return dispatchBusy(store.snapshot().value, roads, Date.now()) ? 'busy' : 'no-route';
    return saved === 'saved' && store.snapshot().value?.id === next.id ? 'ok' : 'storage-error';
  };
  const respond = (phase: NonNullable<DispatchOrder['phase']>, choiceId?: string) =>
    store.update((latest) => {
      if (!latest || latest.id !== order?.id || latest.recalledAt || latest.phase !== order.phase) return null;
      const now = Date.now();
      if (latest.phase === 'pending' && (phase === 'declined' || phase === 'accepted')) {
        const choice =
          phase === 'declined' || !choiceId || choiceId === latest.id
            ? latest
            : latest.alternatives?.find((item) => item.id === choiceId);
        if (!choice) return null;
        return restoreDispatch(
          {
            ...choice,
            id: latest.id,
            target: latest.target,
            alternatives: undefined,
            choiceId: choice.id,
            phase,
            phaseAt: now,
            at: now
          },
          roads,
          bases,
          barriers
        );
      }
      if (latest.phase === 'accepted' && phase === 'contact' && dispatchPosition(latest, roads, now)?.remainingM === 0)
        return { ...latest, phase, phaseAt: now };
      if (latest.phase === 'contact' && phase === 'handover') return { ...latest, phase, phaseAt: now };
      return null;
    });
  /** Refused when another window has replaced the order shown here. */
  const recall = async (): Promise<SaveResult> =>
    order && !order.recalledAt
      ? store.update((latest) =>
          latest?.id === order.id && !latest.recalledAt && latest.phase === order.phase
            ? { ...latest, recalledAt: Date.now() }
            : null
        )
      : 'refused';
  // Reread on every feed tick, so a recalled team becomes available as soon as it is back.
  const busy = useSyncExternalStore(feed?.subscribe ?? emptySubscribe, () =>
    scope ? dispatchBusy(order, roads, Date.now()) : false
  );
  const closeInvalid = () => (store.snapshot().error ? store.clear() : Promise.resolve('refused' as const));
  return {
    recall,
    order,
    respond,
    online,
    busy,
    feed: feed as LocationFeed | null,
    invalid,
    closeInvalid,
    dispatchCustom
  };
}
