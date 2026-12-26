import { storageKeys } from '../../shared/storage/storageKeys';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { LocalNetwork } from '../../data/localNetwork';
import type { RoadSegment } from '../../types/dear';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore, type SaveResult } from '../../shared/storage/recordStore';
import type { RescueBase } from './rescueBase';
import type { DevicePosition, LocationFeed } from './deviceFeed';
import {
  dispatchBusy,
  dispatchPosition,
  planDispatch,
  restoreDispatch,
  type DispatchOrder,
  type DispatchTarget
} from './dispatchOrders';

const noRoads: RoadSegment[] = [];
const emptySubscribe = () => () => {};
/** The current rescue order of one road network, shared by coordinator and resident windows. */
export const dispatchStore = (networkId: string, roads: RoadSegment[], bases: readonly RescueBase[]) =>
  browserRecordStore<DispatchOrder | null>({
    key: storageKeys.rescueOrder(networkId),
    empty: null,
    decode: (text) => {
      if (text.length >= 1_000_000) throw new Error('Rescue order limit');
      return restoreDispatch(JSON.parse(text), roads, bases);
    }
  });

export function useRescueDispatch(network: LocalNetwork | null, bases: readonly RescueBase[]) {
  const store = useMemo(
    () => dispatchStore(network?.source.sha256 ?? '', network?.roads ?? noRoads, bases),
    [network, bases]
  );
  const { value: order } = useRecord(store);
  const feed = useMemo(() => {
    if (!network || !order) return null;
    const listeners = new Set<() => void>();
    let snapshot: DevicePosition[] = [];
    const update = () => {
      const point = dispatchPosition(order, network.roads, Date.now());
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
  }, [network, order]);
  useEffect(() => {
    if (!feed) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) feed.update();
    }, 33);
    return () => clearInterval(timer);
  }, [feed]);

  const dispatch = async (target: DispatchTarget): Promise<'ok' | 'busy' | 'no-route' | 'storage-error'> => {
    if (!network) return 'no-route';
    let result = 'ok' as 'ok' | 'busy' | 'no-route';
    const saved = await store.update((latest) => {
      if (dispatchBusy(latest, network.roads, Date.now())) {
        result = 'busy';
        return null;
      }
      const next = planDispatch(network.roads, bases, target, Date.now());
      result = next ? 'ok' : 'no-route';
      return next;
    });
    return saved === 'failed' ? 'storage-error' : result;
  };
  const dispatchCustom = async (next: DispatchOrder): Promise<'ok' | 'busy' | 'storage-error'> => {
    if (!network) return 'storage-error';
    let result = 'ok' as 'ok' | 'busy';
    const saved = await store.update((latest) => {
      if (dispatchBusy(latest, network.roads, Date.now())) {
        result = 'busy';
        return null;
      }
      return next;
    });
    return saved === 'failed' ? 'storage-error' : result;
  };
  /** Refused when another window has replaced the order shown here. */
  const recall = async (): Promise<SaveResult> =>
    order && !order.recalledAt
      ? store.update((latest) => (latest?.id === order.id ? { ...latest, recalledAt: Date.now() } : null))
      : 'refused';
  // Reread on every feed tick, so a recalled team becomes available as soon as it is back.
  const busy = useSyncExternalStore(feed?.subscribe ?? emptySubscribe, () =>
    network ? dispatchBusy(order, network.roads, Date.now()) : false
  );
  return { recall, order, busy, feed: feed as LocationFeed | null, dispatch, dispatchCustom };
}
