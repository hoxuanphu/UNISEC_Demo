import { storageKeys } from '../../shared/storage/storageKeys';
import { useEffect, useMemo } from 'react';
import type { LocalNetwork } from '../../data/localNetwork';
import type { RoadSegment } from '../../types/dear';
import { useRecord } from '../../shared/hooks/useRecord';
import { browserRecordStore } from '../../shared/storage/recordStore';
import type { RescueBase } from './rescueBase';
import type { DevicePosition, LocationFeed } from './deviceFeed';
import {
  dispatchPosition,
  planDispatch,
  restoreDispatch,
  type DispatchOrder,
  type DispatchTarget
} from './dispatchOrders';

const noRoads: RoadSegment[] = [];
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

  const dispatch = (target: DispatchTarget): 'ok' | 'busy' | 'no-route' | 'storage-error' => {
    if (!network) return 'no-route';
    let result: 'ok' | 'busy' | 'no-route' = 'ok';
    const saved = store.update((latest) => {
      if (latest && (!latest.recalledAt || dispatchPosition(latest, network.roads, Date.now())?.state !== 'arrived')) {
        result = 'busy';
        return latest;
      }
      const next = planDispatch(network.roads, bases, target, Date.now());
      if (!next) result = 'no-route';
      return next ?? latest;
    });
    return result === 'ok' && !saved ? 'storage-error' : result;
  };
  /** Refused when another window has replaced the order shown here. */
  const recall = () =>
    !!order &&
    !order.recalledAt &&
    store.update((latest) => (latest?.id === order.id ? { ...latest, recalledAt: Date.now() } : null));
  return { recall, order, feed: feed as LocationFeed | null, dispatch };
}
