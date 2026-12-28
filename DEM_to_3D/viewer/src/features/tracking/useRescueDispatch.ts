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

function pointToSegmentDistSq(
  p: { x: number; y: number },
  a: { x: number; y: number },
  b: { x: number; y: number }
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return (p.x - (a.x + t * dx)) ** 2 + (p.y - (a.y + t * dy)) ** 2;
}

function closestRoadIdForSegment(
  a: { x: number; y: number },
  b: { x: number; y: number },
  candidates: readonly RoadSegment[]
): string {
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  let bestId = candidates[0].id;
  let bestDist = Infinity;
  for (const road of candidates) {
    for (let i = 1; i < road.points.length; i++) {
      const dist = pointToSegmentDistSq(mid, road.points[i - 1], road.points[i]);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = road.id;
      }
    }
  }
  return bestId;
}

function buildRoadSpanLegs(
  spanStart: number,
  spanEnd: number,
  item: DispatchOrder,
  roads: readonly RoadSegment[],
  startSeq: number,
  hasTerrainSplits: boolean
): DispatchLegInput[] {
  if (spanEnd <= spanStart) return [];
  const roadIds = item.roadIds;
  if (roadIds.length <= 1) {
    return [
      {
        sequenceNo: startSeq,
        kind: 'road',
        roadId: roadIds[0] ?? null,
        fromIndex: spanStart,
        toIndex: spanEnd
      }
    ];
  }
  const candidates = roadIds
    .map((id) => roads.find((road) => road.id === id))
    .filter((road): road is RoadSegment => !!road && road.points.length >= 2);

  if (candidates.length > 0 && item.points.length > spanEnd) {
    const legs: DispatchLegInput[] = [];
    let seq = startSeq;
    let segRoadId = closestRoadIdForSegment(item.points[spanStart], item.points[spanStart + 1], candidates);
    let segStart = spanStart;
    for (let k = spanStart + 1; k < spanEnd; k++) {
      const nextRoadId = closestRoadIdForSegment(item.points[k], item.points[k + 1], candidates);
      if (nextRoadId !== segRoadId) {
        legs.push({ sequenceNo: seq++, kind: 'road', roadId: segRoadId, fromIndex: segStart, toIndex: k });
        segRoadId = nextRoadId;
        segStart = k;
      }
    }
    legs.push({ sequenceNo: seq, kind: 'road', roadId: segRoadId, fromIndex: segStart, toIndex: spanEnd });
    const covered = new Set(legs.map((leg) => leg.roadId));
    if (hasTerrainSplits || (candidates.length === roadIds.length && roadIds.every((id) => covered.has(id)))) {
      return legs;
    }
  }

  const totalEdges = spanEnd - spanStart;
  if (!hasTerrainSplits && totalEdges >= roadIds.length) {
    const legs: DispatchLegInput[] = [];
    let cursor = spanStart;
    for (let i = 0; i < roadIds.length; i++) {
      const remainingRoads = roadIds.length - i;
      const toIndex =
        i === roadIds.length - 1 ? spanEnd : cursor + Math.max(1, Math.floor((spanEnd - cursor) / remainingRoads));
      legs.push({ sequenceNo: startSeq + i, kind: 'road', roadId: roadIds[i], fromIndex: cursor, toIndex });
      cursor = toIndex;
    }
    return legs;
  }

  return [{ sequenceNo: startSeq, kind: 'road', roadId: roadIds[0] ?? null, fromIndex: spanStart, toIndex: spanEnd }];
}

/** Convert a projected viewer `DispatchOrder` into a WGS84 GeoJSON API dispatch option payload. */
export function orderToOptionInput(
  item: DispatchOrder,
  crs: string,
  isPrimary: boolean,
  roads: readonly RoadSegment[] = []
): DispatchOptionInput {
  const coordinates = item.points.map((point) => {
    const geo = roadGeographic(point, crs);
    return [geo.longitude, geo.latitude];
  });
  const lastIdx = Math.max(1, coordinates.length - 1);
  const legs: DispatchLegInput[] = [];
  let seq = 0;
  if (item.terrainLegs && item.terrainLegs.length > 0) {
    const sorted = [...item.terrainLegs].sort((a, b) => a.from - b.from);
    let cursor = 0;
    for (const leg of sorted) {
      if (leg.from > cursor) {
        const roadLegs = buildRoadSpanLegs(cursor, leg.from, item, roads, seq, true);
        legs.push(...roadLegs);
        seq += roadLegs.length;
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
      legs.push(...buildRoadSpanLegs(cursor, lastIdx, item, roads, seq, true));
    }
  } else if (item.terrainOnly) {
    legs.push({ sequenceNo: 0, kind: 'terrain', roadId: null, fromIndex: 0, toIndex: lastIdx });
  } else {
    legs.push(...buildRoadSpanLegs(0, lastIdx, item, roads, 0, false));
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
    options.hazardRevision ??
    ops.dispatch.lastHazardRevision?.() ??
    order?.hazardRevision ??
    activeIncident()?.hazardRevision ??
    1;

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
        orderToOptionInput(checked, crs, true, roads),
        ...(checked.alternatives ?? []).map((alt) => orderToOptionInput(alt, crs, false, roads))
      ];
      const inc = activeIncident();
      const result = await ops.dispatch.issueV2({
        idempotencyKey: `dispatch:${next.id}`,
        expectedHazardRevision: resolveHazardRevision(),
        teamId: checked.teamId,
        baseId: checked.baseId,
        targetRef: checked.target.id,
        revisionId: options.revisionId ?? inc?.latestRevisionId ?? inc?.latestDatasetVersion ?? scope,
        networkVersion: options.networkVersion ?? 'local-network-v1',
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
