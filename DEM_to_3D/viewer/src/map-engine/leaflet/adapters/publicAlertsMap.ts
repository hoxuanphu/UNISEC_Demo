import { createProjector } from '../../../geo/projection/projector';
import type { Hazard, Locale, RoadSegment } from '../../../types/dear';
import * as leaflet from 'leaflet';
import { createLeafletEngine } from '../LeafletEngine';

export type PublicWarningPin = {
  latitude: number;
  longitude: number;
  kind: string;
};

/** Leaflet adapter for the read-only, PII-free public alerts map. */
export function mountPublicAlertsMap(
  container: HTMLElement,
  options: {
    roads: readonly RoadSegment[];
    hazards: readonly Hazard[];
    aoiPoints: ReadonlyArray<{ x: number; y: number }>;
    locale: Locale;
    crs?: string;
  }
): {
  setWarnings: (warnings: readonly PublicWarningPin[], locale: Locale) => void;
  dispose: () => void;
} {
  const projector = createProjector(options.crs ?? 'EPSG:32648');
  const engine = createLeafletEngine(container, { attributionControl: false });
  const { map } = engine;
  const ll = (point: { x: number; y: number }): [number, number] => {
    const p = projector.toGeographic(point);
    return [p.latitude, p.longitude];
  };
  for (const r of options.roads) {
    leaflet
      .polyline(r.points.map(ll), {
        weight: r.status === 'blocked' ? 4 : 2,
        color: r.status === 'blocked' ? '#982415' : '#687c8d'
      })
      .addTo(map);
  }
  for (const h of options.hazards) {
    const name = document.createElement('span');
    name.textContent = h.name[options.locale === 'vi' ? 0 : 1];
    leaflet
      .circleMarker(ll(h.projected), { radius: 7, color: '#ae4800', fillOpacity: 0.8 })
      .addTo(map)
      .bindTooltip(name);
  }
  if (options.aoiPoints.length > 0) {
    map.fitBounds(leaflet.latLngBounds(options.aoiPoints.map(ll)), { padding: [15, 15] });
  } else {
    map.setView([21.72, 104.04], 12);
  }
  const warningsLayer = leaflet.layerGroup().addTo(map);
  let fittedWarnings = options.aoiPoints.length > 0;

  return {
    setWarnings(warnings, locale) {
      if (engine.isDisposed()) return;
      warningsLayer.clearLayers();
      for (const w of warnings) {
        leaflet
          .circleMarker([w.latitude, w.longitude], { radius: 10, color: '#6b2191', fillOpacity: 0.5 })
          .addTo(warningsLayer)
          .bindTooltip(
            w.kind === 'water'
              ? locale === 'vi'
                ? 'Nghi ngập'
                : 'Possible flooding'
              : w.kind === 'road-damage'
                ? locale === 'vi'
                  ? 'Hỏng đường'
                  : 'Road damage'
                : locale === 'vi'
                  ? 'Nghi sạt lở'
                  : 'Possible landslide'
          );
      }
      if (!fittedWarnings && warnings.length > 0) {
        fittedWarnings = true;
        map.fitBounds(leaflet.latLngBounds(warnings.map((w) => [w.latitude, w.longitude] as [number, number])), {
          padding: [24, 24],
          maxZoom: 13
        });
      }
    },
    dispose() {
      engine.dispose();
    }
  };
}
