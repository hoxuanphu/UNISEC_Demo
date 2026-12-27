import type { GeometryRecord } from '../geo/vector/types';
import { markerSize, poiFrameSvg, poiMetrics } from './poiFrame';

const OBSERVATION_KEY = 'dearObservation';
const VALID_KINDS = new Set(['suspected-landslide', 'road-damage', 'water', 'survey', 'help', 'other']);

export function observationKindOf(record: GeometryRecord): string | null {
  const raw = record.feature.properties?.[OBSERVATION_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as { schema?: unknown; kind?: unknown };
  if (obj.schema !== 'field-observation/v1' || typeof obj.kind !== 'string' || !VALID_KINDS.has(obj.kind)) return null;
  return obj.kind;
}

/** Same evidence symbol in Leaflet and the terrain's screen-space layer. */
export function observationSymbol(id: string, observation: { kind: string }, selected: boolean): HTMLSpanElement {
  const icon = document.createElement('span'),
    glyph = document.createElement('b');
  const metrics = poiMetrics(markerSize(false, selected), selected);
  icon.className = 'field-map-symbol';
  icon.style.width = `${metrics.half * 2}px`;
  icon.style.height = `${metrics.height}px`;
  icon.setAttribute('aria-hidden', 'true');
  icon.dataset.fieldId = id;
  icon.innerHTML = poiFrameSvg(selected);
  glyph.textContent = observation.kind === 'survey' ? 'i' : '!';
  icon.append(glyph);
  return icon;
}
