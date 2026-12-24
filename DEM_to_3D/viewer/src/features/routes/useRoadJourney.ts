import { useMemo, useState } from 'react';
import type { RoadSegment } from '../../types/dear';
import { roadGeographic, roadProjected } from '../../geo/projection';
import { type JourneyPreference } from '../../domain/roads/selectedRoadJourney';
import { analyseRoadJourney, type JourneyEndpoint, type JourneySelection } from '../../domain/roads/journeyAnalysis';
export { JOURNEY_ACCESS_LIMIT_M, type JourneyEndpoint } from '../../domain/roads/journeyAnalysis';

/** Keep chosen locations; derive their road connections from current geometry/status. */
export function useRoadJourney(
  roads: RoadSegment[],
  accessLimitM?: number,
  initialPreference: JourneyPreference = 'distance'
) {
  const [preference, setPreference] = useState<JourneyPreference>(initialPreference);
  const [open, setOpenState] = useState(false),
    [picking, setPicking] = useState<'start' | 'end' | null>(null),
    [startSelection, setStart] = useState<JourneySelection | null>(null),
    [endSelection, setEnd] = useState<JourneySelection | null>(null),
    [avoidBlocked, setAvoidBlocked] = useState(true),
    [fitSequence, setFitSequence] = useState(0);
  const setOpen = (value: boolean) => {
    setOpenState(value);
    if (!value) setPicking(null);
  };
  const setPoint = (
    side: 'start' | 'end',
    origin: { x: number; y: number },
    source = 'map',
    label?: string,
    roadIds?: readonly string[],
    roadOrigin?: { x: number; y: number }
  ) => {
    const selection = { origin, source, label, roadIds, roadOrigin };
    if (side === 'start') setStart(selection);
    else setEnd(selection);
    setPicking(null);
    if (side === 'start' ? endSelection : startSelection) setFitSequence((value) => value + 1);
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
  const analysis = useMemo(
    () => analyseRoadJourney(roads, startSelection, endSelection, avoidBlocked, accessLimitM, preference),
    [roads, startSelection, endSelection, avoidBlocked, accessLimitM, preference]
  );
  // A chosen alternative stays chosen only while it exists for the current endpoints.
  const [choice, setChoice] = useState<string | null>(null);
  const { shown, others } = useMemo(() => {
    const routes = analysis.route ? [analysis.route, ...analysis.alternatives] : [];
    const shown = routes.find((route) => route.id === choice) ?? analysis.route;
    return { shown, others: routes.filter((route) => route !== shown) };
  }, [analysis, choice]);
  const { start, end } = analysis;
  const markers = useMemo(() => (open ? journeyMarkers(start, end) : []), [open, start, end]);
  return {
    markers,
    open,
    setOpen,
    picking,
    setPicking,
    ...analysis,
    route: shown,
    /** False once the resident picks another way than the advised one. */
    advised: shown === analysis.route,
    alternatives: others,
    choose: setChoice,
    setPoint,
    pick,
    fitSequence,
    fit: () => setFitSequence((value) => value + 1),
    swap: () => {
      setStart(endSelection);
      setEnd(startSelection);
      setPicking(null);
    },
    clear: (side: 'start' | 'end') => {
      if (side === 'start') setStart(null);
      else setEnd(null);
      setPicking(null);
    },
    avoidBlocked,
    setAvoidBlocked,
    preference,
    setPreference,
    close: () => setOpen(false)
  };
}

/** A/B stay at the chosen coordinates, including a failed network match. */
function journeyMarkers(start: JourneyEndpoint | null, end: JourneyEndpoint | null) {
  return [start, end].flatMap((endpoint, index) =>
    endpoint
      ? [
          {
            ...roadGeographic(endpoint.origin),
            label: index === 0 ? 'A' : 'B',
            name: endpoint.label,
            source: endpoint.source,
            // A named place already has its own symbol: the pin stands on top of it.
            place: /^(community|site):/.test(endpoint.source),
            road:
              !endpoint.source.startsWith('household:') && endpoint.anchor && endpoint.anchor.distance > 1
                ? roadGeographic(endpoint.anchor.point)
                : undefined
          }
        ]
      : []
  );
}
