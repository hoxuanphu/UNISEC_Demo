import { storageKeys } from '../../shared/storage/storageKeys';
import type { LandslideArea } from '../../domain/landslides/landslideAreas';

export const landslideFillOpacityKey = storageKeys.landslideOpacity;
export const defaultLandslideFillOpacity = 0.22;

/** Fill can be hidden without losing the mapped boundary. */
export function landslideFillOpacity(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : defaultLandslideFillOpacity;
}

/** The boundary is geographic geometry; evidence and review state are read in its record. */
export const landslideBoundaryColor = '#ffe36a';
export const landslideBoundaryCasing = '#3c3921';
export function landslideAreaStyle(
  a: Pick<LandslideArea, 'state' | 'review'>,
  selected = false,
  fillOpacity = defaultLandslideFillOpacity,
  compact = false
) {
  return {
    color: landslideBoundaryColor,
    weight: selected ? 3.5 : compact ? 1.6 : 2.5,
    dashArray: a.state === 'potential' ? '8 4' : undefined,
    fillOpacity: landslideFillOpacity(fillOpacity) * (compact && !selected ? 0.16 / defaultLandslideFillOpacity : 1),
    lineCap: 'round' as const,
    lineJoin: 'round' as const
  };
}
