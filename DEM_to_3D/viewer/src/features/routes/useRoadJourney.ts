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
  initialPreference: JourneyPreference = 'vehicle'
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
    const idx = resolveSlotIndex(side, stopSlots);
    if (idx < 0) return;
    const next = stopSlots.map((slot, index) => (index === idx ? { ...slot, selection } : slot));
    setStopSlots(next);
    setPicking(null);
    if (next.filter((slot) => slot.selection).length >= 2) setFitSequence((value) => value + 1);
  };
  const pick = (latitude: number, longitude: number, roadId?: string) => {
    // A deliberate click on a road pins its identity, even beside another network.
    // Clicking empty ground retains the normal nearest-road matching policy.
    if (picking)
      setPoint(
        picking,
        roadProjected(latitude, longitude),
        'map',
        undefined,
        roadId && roads.some((road) => road.id === roadId) ? [roadId] : undefined
      );
  };
  const addStop = (selection: JourneySelection | null = null): string | null => {
    if (stopSlots.length >= MAX_STOPS) return null;
    const id = `via-${nextStopId.current++}`;
    setStopSlots((prev) => {
      if (prev.length >= MAX_STOPS) return prev;
      return [...prev, { id, selection }];
    });
    if (selection && stopSlots.filter((slot) => slot.selection).length >= 1) setFitSequence((value) => value + 1);
    return id;
  };
  const removeStop = (id: string) => {
    if (stopSlots.length <= 2) return;
    const idx = resolveSlotIndex(id, stopSlots);
    if (idx < 0) return;
    const next = stopSlots.filter((_, index) => index !== idx);
    setStopSlots(next);
    if (picking === id || (idx === 0 && picking === 'start') || (idx === stopSlots.length - 1 && picking === 'end'))
      setPicking(null);
    if (next.filter((slot) => slot.selection).length >= 2) setFitSequence((value) => value + 1);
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
  const markers = useMemo(() => (open ? journeyMarkers(stops) : []), [open, stops]);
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
    choose: setChoice,
    setPoint,
    pick,
    addStop,
    removeStop,
    loadSavedRoute,
    fitSequence,
    fit: () => setFitSequence((value) => value + 1),
    swap: () => {
      setStopSlots((prev) => {
        const reversed = [...prev].map((slot) => slot.selection).reverse();
        return prev.map((slot, index) => ({ ...slot, selection: reversed[index] }));
      });
      setPicking(null);
    },
    clear: (side: 'start' | 'end' | string) => {
      const idx = resolveSlotIndex(side, stopSlots);
      if (idx < 0) return;
      setStopSlots((prev) => prev.map((slot, index) => (index === idx ? { ...slot, selection: null } : slot)));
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
  terrainCoveredStops?: ReadonlySet<number>
) {
  return stops.flatMap((endpoint, index) => {
    if (!endpoint) return [];
    const role: 'start' | 'via' | 'end' = index === 0 ? 'start' : index === stops.length - 1 ? 'end' : 'via';
    const hideConnector = terrainCoveredStops?.has(index) || endpoint.source.startsWith('household:');
    return [
      {
        ...roadGeographic(endpoint.origin),
        label: String.fromCharCode(65 + index),
        role,
        name: endpoint.label,
        source: endpoint.source,
        // A named place already has its own symbol: the pin stands on top of it.
        place: /^(community|site):/.test(endpoint.source),
        road:
          !hideConnector && endpoint.anchor && endpoint.anchor.distance > 1
            ? roadGeographic(endpoint.anchor.point)
            : undefined
      }
    ];
  });
}
