import type * as L from 'leaflet';

/** Below this an outline closes up into a dot that no longer shows an extent. */
export const LEGIBLE_AREA_PX = 8;

/** Leave out mapped areas too small to read at this zoom; their road signs still mark what matters. */
export function keepAreasLegible(map: L.Map, areas: L.Polygon[]): () => void {
  const update = () => {
    for (const area of areas) {
      const bounds = area.getBounds();
      if (!bounds.isValid()) continue;
      const size = map
        .latLngToLayerPoint(bounds.getSouthEast())
        .subtract(map.latLngToLayerPoint(bounds.getNorthWest()));
      area.getElement()?.classList.toggle('is-too-small', Math.max(size.x, size.y) < LEGIBLE_AREA_PX);
    }
  };
  update();
  map.on('zoomend', update);
  return () => {
    map.off('zoomend', update);
  };
}
