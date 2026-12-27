import { useEffect } from 'react';
import {
  createLayerGroup,
  createPolygon,
  stopMapEventPropagation,
  toLatLng,
  type LeafletMap,
  type LeafletPolygon
} from '../../map-engine/leaflet';
import type { MapContextGeometry } from './contextGeometry';
import { landslideAreaStyle } from '../landslides/landslideAppearance';
import { useLandslideAppearance } from '../landslides/useLandslideAppearance';
import { mapPane } from './mapLayerOrder';
import { keepAreasLegible } from '../landslides/legibleAreas';
import './context-areas.css';

/** Shared reference polygons. No centroid icons or invented hazard observations. */
export function ContextAreas2D({
  map,
  geometry,
  selectedId,
  onSelect,
  interactive,
  minZoom,
  alwaysVisibleIds,
  compact = false
}: {
  map: LeafletMap | null;
  geometry: MapContextGeometry | undefined;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  interactive: boolean;
  minZoom?: number;
  alwaysVisibleIds?: string[];
  compact?: boolean;
}) {
  const { fillOpacity } = useLandslideAppearance();
  useEffect(() => {
    if (!map || !geometry) return;
    const group = createLayerGroup();
    const pinned = createLayerGroup().addTo(map);
    const minor: LeafletPolygon[] = [];
    for (const area of geometry.areas) {
      const water = area.kind === 'water',
        selected = area.id === selectedId;
      const style = landslideAreaStyle({ state: 'occurred', review: 'unreviewed' }, selected, fillOpacity, compact);
      const polygon = createPolygon(
        area.coordinates.map(([lon, lat]) => toLatLng(lat, lon)),
        {
          pane: mapPane(water ? 'boundary' : 'landslides'),
          color: water ? '#6497a2' : style.color,
          weight: water ? 0 : Math.max(style.weight, area.responsePriority === 'urgent' ? 2.6 : 1.9),
          fillOpacity: water ? 0.2 : style.fillOpacity,
          interactive: interactive && !water,
          className: water
            ? 'map-context-water'
            : 'map-context-landslide priority-' + (area.responsePriority ?? 'routine')
        }
      ).addTo(alwaysVisibleIds?.includes(area.id) ? pinned : group);
      polygon.getElement()?.setAttribute('data-context-area', area.id);
      if (!water && !selected && area.responsePriority !== 'urgent' && !alwaysVisibleIds?.includes(area.id))
        minor.push(polygon);
      if (!water && interactive)
        polygon.on('click', (event) => {
          stopMapEventPropagation(event.originalEvent);
          onSelect?.(area.id);
        });
    }
    // Keep areas at route overview scales; the floor only hides remote, regional specks.
    const show = () => {
      if (minZoom === undefined || map.getZoom() >= minZoom) group.addTo(map);
      else group.remove();
    };
    show();
    map.on('zoomend', show);
    const disposeLegibility = keepAreasLegible(map, minor);
    return () => {
      disposeLegibility();
      map.off('zoomend', show);
      group.remove();
      pinned.remove();
    };
  }, [map, geometry, selectedId, onSelect, interactive, minZoom, alwaysVisibleIds, compact, fillOpacity]);
  return null;
}
