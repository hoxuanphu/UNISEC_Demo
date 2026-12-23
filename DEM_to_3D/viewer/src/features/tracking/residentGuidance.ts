import { createResidentLocation } from './residentLocation';
import type { LocalNetwork } from '../../data/localNetwork';
import type { RoadSegment } from '../../types/dear';
import { analyseRoadJourney } from '../../domain/roads/journeyAnalysis';
import { journeyRoadIds } from '../../domain/roads/roadSections';
import type { RescueBase } from './rescueBase';
import type { DispatchTarget } from './dispatchOrders';
type Point = { x: number; y: number };
export type ResidentGuidance = {
  schema: 1;
  startedAt?: number;
  pausedAt?: number;
  id: string;
  recipientId: string;
  mode: 'hold' | 'route';
  issuedAt: string;
  issuedBy: string;
  origin: Point;
  destination: RescueBase | null;
  roadIds: string[];
};
export type RouteProposal = { schema: 1; name: [string, string]; roadIds: string[]; end: Point };
export function routeProposalOf(value: unknown): RouteProposal | null {
  const p = value as RouteProposal;
  return p?.schema === 1 &&
    Array.isArray(p.name) &&
    p.name.length === 2 &&
    p.name.every((s) => typeof s === 'string' && s.length <= 200) &&
    Array.isArray(p.roadIds) &&
    p.roadIds.length > 0 &&
    p.roadIds.length < 3000 &&
    p.roadIds.every((id) => typeof id === 'string' && id.length < 200) &&
    Number.isFinite(p.end?.x) &&
    Number.isFinite(p.end?.y)
    ? p
    : null;
}
export function guidanceRoute(network: LocalNetwork, entry: ResidentGuidance) {
  if (entry.mode !== 'route' || !entry.destination) return null;
  const roads = network.roads.filter((road) => entry.roadIds.includes(road.id));
  return analyseRoadJourney(
    roads,
    { origin: entry.origin, source: 'guidance:origin' },
    { origin: entry.destination.projected, source: entry.destination.id },
    true,
    30,
    'conditions'
  ).route;
}
export function plannedGuidance(
  roads: RoadSegment[],
  target: DispatchTarget,
  destination: RescueBase | null,
  issuedBy: string
): ResidentGuidance | null {
  const route = destination
    ? analyseRoadJourney(
        roads,
        { origin: target.point, source: target.id },
        { origin: destination.projected, source: destination.id },
        true,
        30,
        'conditions'
      ).route
    : null;
  if (destination && !route) return null;
  const ids = route ? journeyRoadIds(roads, route.segs) : [];
  return {
    schema: 1,
    id: crypto.randomUUID(),
    recipientId: target.id,
    mode: destination ? 'route' : 'hold',
    issuedAt: new Date().toISOString(),
    issuedBy: issuedBy.trim().slice(0, 100),
    origin: target.point,
    destination,
    roadIds: ids
  };
}
export function validGuidance(value: unknown): value is ResidentGuidance {
  const e = value as ResidentGuidance,
    p = (at: Point) => Number.isFinite(at?.x) && Number.isFinite(at?.y);
  return (
    !!e &&
    e.schema === 1 &&
    typeof e.id === 'string' &&
    typeof e.recipientId === 'string' &&
    e.recipientId.length <= 100 &&
    ['hold', 'route'].includes(e.mode) &&
    (e.startedAt === undefined || (Number.isFinite(e.startedAt) && e.startedAt > 0)) &&
    (e.pausedAt === undefined || (Number.isFinite(e.pausedAt) && !!e.startedAt && e.pausedAt >= e.startedAt)) &&
    Number.isFinite(Date.parse(e.issuedAt)) &&
    typeof e.issuedBy === 'string' &&
    e.issuedBy.length <= 100 &&
    p(e.origin) &&
    Array.isArray(e.roadIds) &&
    e.roadIds.length < 3000 &&
    e.roadIds.every((id) => typeof id === 'string' && id.length < 200) &&
    ((e.mode === 'hold' && e.destination === null) ||
      (e.mode === 'route' &&
        !!e.destination &&
        typeof e.destination.id === 'string' &&
        p(e.destination.projected) &&
        Array.isArray(e.destination.name) &&
        e.destination.name.length === 2 &&
        e.destination.name.every((s) => typeof s === 'string' && s.length <= 200)))
  );
}
export function initialGuidance(
  network: LocalNetwork,
  recipientId: string,
  bases: readonly RescueBase[]
): ResidentGuidance | null {
  const position = createResidentLocation(
    network.roads,
    network.conditions?.areaLinks ?? [],
    0,
    0,
    bases
  )?.getSnapshot()[0];
  if (!position) return null;
  const target = { id: recipientId, name: position.name, point: position.point };
  return (
    bases
      .flatMap((base) => {
        const entry = plannedGuidance(network.roads, target, base, 'Coordination');
        const route = entry && guidanceRoute(network, entry);
        return entry && route ? [{ entry, length: route.lengthKm }] : [];
      })
      .filter((item) => item.length > 0.05)
      .sort((a, b) => a.length - b.length)[0]?.entry ?? null
  );
}

/** Starts a trip, or resumes a paused one from where it stopped. */
export function startedGuidance(entry: ResidentGuidance, now: number): ResidentGuidance {
  if (entry.startedAt && !entry.pausedAt) return entry;
  return {
    ...entry,
    startedAt: entry.startedAt && entry.pausedAt ? entry.startedAt + Math.max(0, now - entry.pausedAt) : now,
    pausedAt: undefined
  };
}
export function pausedGuidance(entry: ResidentGuidance, now: number): ResidentGuidance {
  return entry.startedAt && !entry.pausedAt ? { ...entry, pausedAt: now } : entry;
}
export function unstartedGuidance(entry: ResidentGuidance): ResidentGuidance {
  return entry.startedAt === undefined && entry.pausedAt === undefined
    ? entry
    : { ...entry, startedAt: undefined, pausedAt: undefined };
}
