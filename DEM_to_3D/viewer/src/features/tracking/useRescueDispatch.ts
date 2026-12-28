import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { DispatchPhase, DispatchPhaseV2 } from '../../contracts/dispatch';
import { applyDispatchPhase, recallDispatchOrder } from '../../domain/rescue/dispatchLifecycle';
import type { HybridBarrier } from '../../domain/roads/hybridRoutePlan';
import { dataCrs, roadGeographic } from '../../geo/projection';
import type { DispatchLegInput, DispatchOptionInput } from '../../repositories/contracts/ops';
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

/** Convert a projected viewer `DispatchOrder` into a WGS84 GeoJSON API dispatch option payload. */
export function orderToOptionInput(item: DispatchOrder, crs: string, isPrimary: boolean): DispatchOptionInput {
  const coordinates = item.points.map((point) => {
    const geo = roadGeographic(point, crs);
    return [geo.longitude, geo.latitude];
  });
  const lastIdx = Math.max(1, coordinates.length - 1);
  const legs: DispatchLegInput[] = [];
  let seq = 1;
  if (item.terrainLegs && item.terrainLegs.length > 0) {
    const sorted = [...item.terrainLegs].sort((a, b) => a.from - b.from);
    let cursor = 0;
    for (const leg of sorted) {
      if (leg.from > cursor) {
        legs.push({
          sequenceNo: seq++,
          kind: 'road',
          roadId: item.roadIds[0] ?? null,
          fromIndex: cursor,
          toIndex: leg.from
        });
      }
      legs.push({
        sequenceNo: seq++,
        kind: 'terrain',
        roadId: null,
        fromIndex: leg.from,
        toIndex: leg.to
      });
      cursor = leg.to;
    }
    if (cursor < lastIdx) {
      legs.push({
        sequenceNo: seq,
        kind: 'road',
        roadId: item.roadIds[0] ?? null,
        fromIndex: cursor,
        toIndex: lastIdx
      });
    }
  } else {
    legs.push({
      sequenceNo: 1,
      kind: item.terrainOnly ? 'terrain' : 'road',
      roadId: item.terrainOnly ? null : (item.roadIds[0] ?? null),
      fromIndex: 0,
      toIndex: lastIdx
    });
  }
  return {
    baseId: item.baseId,
    mode: item.mode ?? 'foot',
    isPrimary,
    direction: 'outbound',
    routeGeom: { type: 'LineString', coordinates },
    legs
  };
}

export type RescueDispatchOptions = {
  crs?: string;
  hazardRevision?: number;
  revisionId?: string;
  networkVersion?: string;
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
  roads: RoadSegment[],
  options: RescueDispatchOptions = {}
) {
  const { ops, auth } = useRepositories();
  const { isDrill, isApi, online, lastSyncedAt } = useRepositoryConnection();
  const crs = options.crs ?? dataCrs;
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

  // Reread on every feed tick, so a recalled team becomes available as soon as it is back.
  const getBusy = () => (scope ? dispatchBusy(order, roads, Date.now(), barriers) : false);
  const busy = useSyncExternalStore(feed?.subscribe ?? emptySubscribe, getBusy, getBusy);

  const activeIncident = () => {
    const session = auth?.snapshot().session;
    return session?.incidents.find((item) => item.id === session.activeIncidentId);
  };

  const resolveHazardRevision = () =>
    options.hazardRevision ?? order?.hazardRevision ?? activeIncident()?.hazardRevision ?? 1;

  const dispatchCustom = async (
    next: DispatchOrder | null,
    alternatives: DispatchOrder[] = []
  ): Promise<'ok' | 'busy' | 'no-route' | 'storage-error'> => {
    if (!scope || !next) return 'no-route';
    if (isApi) {
      if (!online || !ops.dispatch.issueV2) return 'storage-error';
      const checked = restoreDispatch(
        { ...next, phase: 'pending', phaseAt: Date.now(), alternatives },
        roads,
        bases,
        barriers
      );
      if (!checked || JSON.stringify(checked).length >= 1_000_000) return 'no-route';
      const apiOptions: DispatchOptionInput[] = [
        orderToOptionInput(checked, crs, true),
        ...(checked.alternatives ?? []).map((alt) => orderToOptionInput(alt, crs, false))
      ];
      const inc = activeIncident();
      const result = await ops.dispatch.issueV2({
        idempotencyKey: `dispatch:${next.id}`,
        expectedHazardRevision: resolveHazardRevision(),
        teamId: checked.teamId,
        baseId: checked.baseId,
        targetRef: checked.target.id,
        revisionId: options.revisionId ?? inc?.latestDatasetVersion ?? scope,
        networkVersion: options.networkVersion ?? scope,
        mode: checked.mode,
        routeLabel: checked.routeLabel,
        gapM: checked.gapM,
        options: apiOptions
      });
      if (result === 'saved') return 'ok';
      if (result === 'conflict' || result === 'refused') {
        const code = ops.dispatch.lastConflict?.()?.code;
        return code === 'team_busy' || busy ? 'busy' : 'no-route';
      }
      return 'storage-error';
    }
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

  const respond = async (
    phase: DispatchPhase | DispatchPhaseV2,
    choiceId?: string,
    extra: {
      readyConfirmed?: boolean;
      confirmResumed?: boolean;
      returnOptions?: DispatchOptionInput[];
      reason?: string;
    } = {}
  ): Promise<SaveResult> => {
    if (isApi) {
      if (!online || !order || !ops.dispatch.updatePhaseV2) return 'failed';
      const result = await ops.dispatch.updatePhaseV2({
        orderId: order.serverId ?? order.id,
        phase,
        ifVersion: order.version ?? 1,
        expectedHazardRevision: resolveHazardRevision(),
        choiceId,
        readyConfirmed: extra.readyConfirmed,
        confirmResumed: extra.confirmResumed,
        returnOptions: extra.returnOptions,
        reason: extra.reason
      });
      if (result === 'saved') return 'saved';
      if (result === 'conflict' || result === 'refused') return 'refused';
      return 'failed';
    }
    const v1Phase = (
      phase === 'en_route' ? 'accepted' : phase === 'returning' || phase === 'arrived' ? 'handover' : phase
    ) as DispatchPhase;
    return store.update((latest) => {
      const now = Date.now();
      return applyDispatchPhase(latest, order?.id, order?.phase, v1Phase, now, roads, bases, barriers, {
        choiceId,
        arrived: latest ? dispatchPosition(latest, roads, now, barriers)?.remainingM === 0 : false
      });
    });
  };

  /** Refused when another window has replaced the order shown here. */
  const recall = async (extra: { atBaseConfirmed?: boolean; reason?: string } = {}): Promise<SaveResult> => {
    if (isApi) {
      if (!online || !order || !ops.dispatch.recallV2) return 'failed';
      const result = await ops.dispatch.recallV2({
        orderId: order.serverId ?? order.id,
        ifVersion: order.version,
        atBaseConfirmed: extra.atBaseConfirmed,
        reason: extra.reason
      });
      if (result === 'saved') return 'saved';
      if (result === 'conflict' || result === 'refused') return 'refused';
      return 'failed';
    }
    return order && !order.recalledAt
      ? store.update((latest) => recallDispatchOrder(latest, order.id, order.phase, Date.now()))
      : 'refused';
  };

  const resume = async (resumeOptions: DispatchOptionInput[], reason?: string): Promise<SaveResult> => {
    if (!isApi || !online || !order || !ops.dispatch.resumeV2) return 'failed';
    const result = await ops.dispatch.resumeV2({
      orderId: order.serverId ?? order.id,
      ifVersion: order.version ?? 1,
      expectedHazardRevision: resolveHazardRevision(),
      options: resumeOptions,
      reason
    });
    if (result === 'saved') return 'saved';
    if (result === 'conflict' || result === 'refused') return 'refused';
    return 'failed';
  };

  const closeInvalid = () => (store.snapshot().error ? store.clear() : Promise.resolve('refused' as const));
  const conflict = isApi ? (ops.dispatch.lastConflict?.() ?? null) : null;
  const effectiveSyncedAt = isApi ? (ops.dispatch.lastSyncedAt?.() ?? lastSyncedAt) : lastSyncedAt;
  return {
    recall,
    resume,
    order,
    respond,
    online,
    busy,
    feed: feed as LocationFeed | null,
    invalid,
    closeInvalid,
    dispatchCustom,
    lastSyncedAt: effectiveSyncedAt,
    conflict,
    isApi
  };
}
