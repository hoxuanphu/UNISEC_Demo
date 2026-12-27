import { useMemo, useRef, useState } from 'react';
import type { RoadSegment } from '../../types/dear';
import { roadGeographic, roadProjected } from '../../geo/projection';
import {
  analyseMultiStopJourney,
  type JourneyEndpoint,
  type JourneySelection
} from '../../domain/roads/journeyAnalysis';
import type { JourneyPreference } from '../../domain/roads/selectedRoadJourney';
export { JOURNEY_ACCESS_LIMIT_M, type JourneyEndpoint } from '../../domain/roads/journeyAnalysis';
export type { RouteTravelMode } from './savedRoutes';

const MAX_STOPS = 10;

type StopSlot = { id: string; selection: JourneySelection | null };

function resolveSlotIndex(target: 'start' | 'end' | string, slots: readonly StopSlot[]): number {
  if (target === 'start') return 0;
  if (target === 'end') return slots.length - 1;
  return slots.findIndex((slot) => slot.id === target);
}

/** Keep chosen locations; derive their road connections from current geometry/status. */
export function useRoadJourney(
  roads: RoadSegment[],
  accessLimitM?: number,
  initialPreference: JourneyPreference = 'distance',
  crs?: string
) {
  const nextStopId = useRef(1);
  const [preference, setPreference] = useState<JourneyPreference>(initialPreference);
  const [open, setOpenState] = useState(false),
    [picking, setPicking] = useState<'start' | 'end' | string | null>(null),
    [stopSlots, setStopSlots] = useState<StopSlot[]>([
      { id: 'start', selection: null },
      { id: 'end', selection: null }
    ]),
    [avoidBlocked, setAvoidBlocked] = useState(true),
    [fitSequence, setFitSequence] = useState(0);
  // Keep a synchronous mirror so consecutive updates in the same turn (e.g. setting
  // start and end together on mount) build on each other instead of overwriting.
  const stopSlotsRef = useRef(stopSlots);
  stopSlotsRef.current = stopSlots;
  const updateSlots = (updater: (prev: StopSlot[]) => StopSlot[], fitIfReady = false) => {
    const next = updater(stopSlotsRef.current);
    if (next === stopSlotsRef.current) return;
    stopSlotsRef.current = next;
    setStopSlots(next);
    if (fitIfReady && next.filter((slot) => slot.selection).length >= 2) setFitSequence((value) => value + 1);
  };
  const setOpen = (value: boolean) => {
    setOpenState(value);
    if (!value) setPicking(null);
  };
  const setPoint = (
    side: 'start' | 'end' | string,
    origin: { x: number; y: number },
    source = 'map',
    label?: string,
    roadIds?: readonly string[],
    roadOrigin?: { x: number; y: number }
  ) => {
    const selection: JourneySelection = { origin, source, label, roadIds, roadOrigin };
    updateSlots((prev) => {
      const idx = resolveSlotIndex(side, prev);
      if (idx < 0) return prev;
      return prev.map((slot, index) => (index === idx ? { ...slot, selection } : slot));
    }, true);
    setPicking(null);
  };
  const pick = (latitude: number, longitude: number, roadId?: string) => {
    // A deliberate click on a road pins its identity, even beside another network.
    // Clicking empty ground retains the normal nearest-road matching policy.
    if (picking)
      setPoint(
        picking,
        roadProjected(latitude, longitude, crs),
        'map',
        undefined,
        roadId && roads.some((road) => road.id === roadId) ? [roadId] : undefined
      );
  };
  const addStop = (selection: JourneySelection | null = null): string | null => {
    if (stopSlotsRef.current.length >= MAX_STOPS) return null;
    const id = `via-${nextStopId.current++}`;
    updateSlots((prev) => (prev.length >= MAX_STOPS ? prev : [...prev, { id, selection }]), Boolean(selection));
    return id;
  };
  const removeStop = (id: string) => {
    const prev = stopSlotsRef.current;
    if (prev.length <= 2) return;
    const idx = resolveSlotIndex(id, prev);
    if (idx < 0) return;
    updateSlots((current) => {
      if (current.length <= 2) return current;
      const currentIdx = resolveSlotIndex(id, current);
      if (currentIdx < 0) return current;
      return current.filter((_, index) => index !== currentIdx);
    }, true);
    if (picking === id || (idx === 0 && picking === 'start') || (idx === prev.length - 1 && picking === 'end'))
      setPicking(null);
  };
  const loadSavedRoute = (
    selections: ReadonlyArray<JourneySelection>,
    mode: JourneyPreference,
    avoidBlockedValue: boolean
  ) => {
    if (selections.length < 2) return;
    const clamped = selections.slice(0, MAX_STOPS);
    const slots: StopSlot[] = clamped.map((selection, index) => ({
      id: index === 0 ? 'start' : index === clamped.length - 1 ? 'end' : `via-${nextStopId.current++}`,
      selection
    }));
    stopSlotsRef.current = slots;
    setStopSlots(slots);
    setPreference(mode);
    setAvoidBlocked(avoidBlockedValue);
    setPicking(null);
    setChoice(null);
    setFitSequence((value) => value + 1);
  };
  const selections = useMemo(() => stopSlots.map((slot) => slot.selection), [stopSlots]);
  const analysis = useMemo(
    () => analyseMultiStopJourney(roads, selections, avoidBlocked, accessLimitM, preference),
    [roads, selections, avoidBlocked, accessLimitM, preference]
  );
  // A chosen alternative stays chosen only while it exists for the current endpoints.
  const [choice, setChoice] = useState<string | null>(null);
  const { shown, others } = useMemo(() => {
    const routes = analysis.route ? [analysis.route, ...analysis.alternatives] : [];
    const shown = routes.find((route) => route.id === choice) ?? analysis.route;
    return { shown, others: routes.filter((route) => route !== shown) };
  }, [analysis, choice]);
  const { stops } = analysis;
  const stopIds = useMemo(() => stopSlots.map((slot) => slot.id), [stopSlots]);
  const markers = useMemo(() => (open ? journeyMarkers(stops, undefined, crs) : []), [open, stops, crs]);
  return {
    markers,
    open,
    setOpen,
    picking,
    setPicking,
    ...analysis,
    stopIds,
    selections,
    route: shown,
    /** False once the resident picks another way than the advised one. */
    advised: shown === analysis.route,
    alternatives: others,
    choice,
    choose: setChoice,
    setPoint,
    pick,
    addStop,
    removeStop,
    loadSavedRoute,
    fitSequence,
    fit: () => setFitSequence((value) => value + 1),
    swap: () => {
      updateSlots((prev) => {
        const reversed = [...prev].map((slot) => slot.selection).reverse();
        return prev.map((slot, index) => ({ ...slot, selection: reversed[index] }));
      });
      setPicking(null);
    },
    clear: (side: 'start' | 'end' | string) => {
      updateSlots((prev) => {
        const idx = resolveSlotIndex(side, prev);
        if (idx < 0) return prev;
        return prev.map((slot, index) => (index === idx ? { ...slot, selection: null } : slot));
      });
      setPicking(null);
    },
    avoidBlocked,
    setAvoidBlocked,
    preference,
    setPreference,
    close: () => setOpen(false)
  };
}

/** A/B/C... stay at the chosen coordinates, including a failed network match. */
export function journeyMarkers(
  stops: ReadonlyArray<JourneyEndpoint | null>,
  terrainCoveredStops?: ReadonlySet<number>,
  crs?: string
) {
  return stops.flatMap((endpoint, index) => {
    if (!endpoint) return [];
    const role: 'start' | 'via' | 'end' = index === 0 ? 'start' : index === stops.length - 1 ? 'end' : 'via';
    const hideConnector = terrainCoveredStops?.has(index) || endpoint.source.startsWith('household:');
    return [
      {
        ...roadGeographic(endpoint.origin, crs),
        label: String.fromCharCode(65 + index),
        role,
        name: endpoint.label,
        source: endpoint.source,
        // A named place already has its own symbol: the pin stands on top of it.
        place: /^(community|site):/.test(endpoint.source),
        road:
          !hideConnector && endpoint.anchor && endpoint.anchor.distance > 1
            ? roadGeographic(endpoint.anchor.point, crs)
            : undefined
      }
    ];
  });
}
