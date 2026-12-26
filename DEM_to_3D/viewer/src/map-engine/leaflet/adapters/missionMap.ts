import type { DispatchOrder } from '../../../contracts/dispatch';
import { roadGeographic } from '../../../geo/projection';
import { createLeafletEngine, leaflet } from '../LeafletEngine';

type PositionFeed = {
  getSnapshot: () => ReadonlyArray<{ point: { x: number; y: number } }>;
  subscribe: (listener: () => void) => () => void;
};

/** Leaflet adapter for the rescue-team drill mission map. */
export function mountMissionMap(
  container: HTMLElement,
  options: {
    order: DispatchOrder;
    feed: PositionFeed | null;
  }
): { dispose: () => void } {
  const ll = (p: { x: number; y: number }): [number, number] => {
    const g = roadGeographic(p);
    return [g.latitude, g.longitude];
  };
  const engine = createLeafletEngine(container, { attributionControl: false });
  const { map } = engine;
  const path = leaflet.polyline(options.order.points.map(ll), { color: '#3866b1', weight: 5 }).addTo(map);
  for (const leg of options.order.terrainLegs ?? []) {
    leaflet
      .polyline(options.order.points.slice(leg.from, leg.to + 1).map(ll), {
        color: '#aa5010',
        weight: 5,
        dashArray: '7 4'
      })
      .addTo(map);
  }
  map.fitBounds(path.getBounds(), { padding: [30, 30], maxZoom: 17 });
  leaflet
    .circleMarker(ll(options.order.target.point), { radius: 10, color: '#b22222' })
    .addTo(map)
    .bindTooltip(options.order.target.name[0].replace(/[<>&]/g, ''), { direction: 'bottom' });
  const marker = leaflet.circleMarker(ll(options.order.points[0]), { color: '#006854', fillOpacity: 1 }).addTo(map);
  const update = () => {
    const pos = options.feed?.getSnapshot()[0];
    if (pos) marker.setLatLng(ll(pos.point));
  };
  update();
  const unsubscribe = options.feed?.subscribe(update);
  return {
    dispose() {
      unsubscribe?.();
      engine.dispose();
    }
  };
}
