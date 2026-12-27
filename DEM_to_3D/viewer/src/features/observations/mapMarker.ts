import { poiGeometry } from '../map/poiGeometry';
import { createDivIcon, createMarker, type LeafletLatLng, type LeafletMarker } from '../../map-engine/leaflet';
import type { GeometryRecord } from '../../geo/vector/types';
import { observationSymbol } from './observationSymbol';
import type { FieldObservation } from './model';
import './observations.css';
/** Evidence remains a source point, never an automatically confirmed incident. */
export function observationMarker(
  position: LeafletLatLng,
  record: GeometryRecord,
  observation: FieldObservation,
  options: { pane: string; selected: boolean; interactive: boolean }
): LeafletMarker {
  const icon = observationSymbol(record.id, observation, options.selected);
  return createMarker(position, {
    pane: options.pane,
    keyboard: options.interactive,
    interactive: options.interactive,
    zIndexOffset: options.selected ? 1000 : 0,
    icon: createDivIcon({
      html: icon,
      className:
        'field-map-marker' +
        (observation.kind === 'survey' ? ' is-survey' : observation.kind === 'help' ? ' is-help' : '') +
        (options.selected ? ' is-selected map-selected-reference' : ''),
      ...poiGeometry(options.selected),
      tooltipAnchor: [0, -30]
    })
  });
}
