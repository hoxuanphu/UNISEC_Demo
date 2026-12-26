import { dispatchTeamId, type DispatchOrder, type DispatchTarget } from '../../contracts/dispatch';
import {
  dispatchOrderRoute,
  isDispatchOccupied,
  isReturnRouteClear,
  planDispatch
} from '../../domain/rescue/dispatchLifecycle';
import { isTerrainEdge, restoreDispatch, validateDispatchSafety } from '../../domain/rescue/rescueSafety';
import type { HybridBarrier } from '../../domain/roads/hybridRoutePlan';
import { isRoadCutOff } from '../../domain/roads/roadConditions';
import { nearestRoadAnchor } from '../../domain/roads/selectedRoadJourney';
import { walkMetresPerSecond } from '../../domain/roads/travelSpeed';
import type { RoadSegment } from '../../types/dear';
import { simulationPoint } from '../routes/routeSimulation';
import { deviceSpeeds, deviceTimeLapse, measure, type DevicePosition } from './deviceFeed';

export type { DispatchOrder, DispatchTarget };
export { dispatchOrderRoute, dispatchTeamId, planDispatch, restoreDispatch, validateDispatchSafety };

const allowed = (roads: RoadSegment[]) => roads.filter((road) => !isRoadCutOff(road));

/**
 * Simulation-clock position along an active dispatch order.
 * Kept outside `domain/` so pure rescue rules remain free of `deviceFeed` and wall-clock speedups.
 * Signals continue while the team holds at the approach; arrival does not certify evacuation.
 */
export function dispatchPosition(
  order: DispatchOrder,
  roads: RoadSegment[],
  now: number,
  barriers: readonly HybridBarrier[] = []
): DevicePosition | null {
  if (order.phase === 'declined') return null;
  if (order.recalledAt && !isReturnRouteClear(order, roads, barriers)) return null;
  const vertices = order.approachPoints ? [...order.points, ...order.approachPoints.slice(1)] : order.points;
  const path = measure({ points: vertices });
  if (!path || path.points.length !== vertices.length) return null;
  const onFoot = (i: number) => i >= order.points.length || isTerrainEdge(order, i);
  const durations = path.stations.map((at, i) =>
    i
      ? (at - path.stations[i - 1]) /
        ((onFoot(i) || order.mode === 'foot' ? walkMetresPerSecond : deviceSpeeds.rescue) * deviceTimeLapse)
      : 0
  );
  const totalDurationS = durations.reduce((n, t) => n + t, 0);
  const elapsedS = order.phase === 'pending' ? 0 : Math.max(0, ((order.recalledAt ?? now) - order.at) / 1000 - 2);
  const outboundS = Math.min(totalDurationS, elapsedS);
  const effectiveS = order.recalledAt
    ? Math.max(0, outboundS - Math.max(0, (now - order.recalledAt) / 1000))
    : outboundS;
  let remainingS = effectiveS,
    edge = 1;
  while (edge < durations.length - 1 && remainingS > durations[edge]) {
    remainingS -= durations[edge++];
  }
  const onTerrain = onFoot(edge);
  const stationM =
    effectiveS >= totalDurationS
      ? path.total
      : path.stations[edge - 1] +
        (path.stations[edge] - path.stations[edge - 1]) * Math.min(1, remainingS / durations[edge]);
  const point = simulationPoint(path, stationM);
  const approachPath = order.approachPoints || order.terrainLegs?.length;
  const road =
    !order.terrainOnly && !onTerrain
      ? (() => {
          const anchor = nearestRoadAnchor(
            allowed(roads).filter((item) => order.roadIds.includes(item.id)),
            point,
            3
          );
          return roads.find((item) => item.id === anchor?.roadId);
        })()
      : roads.find((item) => item.id === order.roadIds.at(-1));
  if (!order.terrainOnly && !onTerrain && !road) return null;

  const arrivedAtTarget = !order.recalledAt && effectiveS >= totalDurationS;
  const totalM = path.total;
  const remainingM = order.recalledAt ? Math.max(0, stationM) : Math.max(0, totalM - stationM);
  const terrainLabel: [string, string] = order.routeLabel
    ? [`Men theo địa hình (${order.routeLabel[0]})`, `Terrain path (${order.routeLabel[1]})`]
    : ['Đoạn men theo địa hình', 'Terrain path'];
  return {
    id: dispatchTeamId,
    role: 'rescue',
    name: ['Đội cứu hộ 05', 'Rescue team 05'],
    point,
    stationM,
    updatedAt: Math.floor(now / 1000) * 1000,
    state: order.recalledAt
      ? stationM > 0
        ? 'moving'
        : 'arrived'
      : order.phase === 'pending' || now - order.at < 2000
        ? 'dispatching'
        : !arrivedAtTarget
          ? 'responding'
          : order.phase === 'accepted' ||
              (!approachPath && !order.terrainOnly && (order.target.id.startsWith('household:') || order.gapM > 30))
            ? 'waiting'
            : 'assisting',
    approachGapM: approachPath || order.terrainOnly ? 0 : order.gapM,
    roadId: onTerrain ? 'terrain' : (road?.id ?? 'terrain'),
    roadName: onTerrain ? terrainLabel : (road?.name ?? terrainLabel),
    roadStatus: onTerrain ? 'open' : (road?.status ?? 'open'),
    baseId: order.baseId,
    targetId: order.recalledAt ? undefined : order.target.id,
    targetName: order.target.name,
    missionId: 'dispatch:' + order.id,
    awaitingConfirmation: order.phase === 'pending' && !order.recalledAt,
    source: 'scenario',
    ...(order.routeLabel ? { routeLabel: order.routeLabel } : {}),
    remainingM,
    onTerrain
  };
}

/** The team takes no new order until it has been recalled and is confirmed back at its assembly point. */
export function dispatchBusy(
  order: DispatchOrder | null,
  roads: RoadSegment[],
  now: number,
  barriers: readonly HybridBarrier[] = []
): boolean {
  if (!order) return false;
  const returnConfirmed = Boolean(
    order.recalledAt &&
    isReturnRouteClear(order, roads, barriers) &&
    dispatchPosition(order, roads, now, barriers)?.state === 'arrived'
  );
  return isDispatchOccupied(order, returnConfirmed);
}
