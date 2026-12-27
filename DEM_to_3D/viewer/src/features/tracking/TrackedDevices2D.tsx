import { stopCamera } from '../map/stopCamera';
import { useEffect, useRef } from 'react';
import type { LeafletMap, LeafletZoomAnimEvent } from '../../map-engine/leaflet';
import type { Locale } from '../../types/dear';
import type { LocationFeed } from './deviceFeed';
import { roadGeographic } from '../../geo/projection';
import { createTrackingOverlay } from './trackingOverlay';
import { POINT_ZOOM } from '../map/selectionScale';
import './tracked-devices.css';
export function TrackedDevices2D({
  map,
  feed,
  locale,
  crs,
  interactive,
  onRoad,
  onDevice,
  selectedId,
  selfId,
  heading = null
}: {
  map: LeafletMap | null;
  feed: LocationFeed | null;
  locale: Locale;
  crs?: string;
  interactive: boolean;
  onRoad?: (id: string) => void;
  onDevice?: (id: string) => void;
  selectedId?: string | null;
  /** The phone's own device, and the way it faces when the phone reports it. */
  selfId?: string | null;
  heading?: number | null;
}) {
  const live = useRef({ interactive, onRoad, onDevice, selectedId });
  live.current = { interactive, onRoad, onDevice, selectedId };
  const runtime = useRef<ReturnType<typeof createTrackingOverlay> | null>(null);
  useEffect(() => {
    if (!map || !feed) return;
    let zoomView: LeafletZoomAnimEvent | null = null,
      settleFrame = 0;
    const overlay = createTrackingOverlay(
      map.getContainer().parentElement ?? map.getContainer(),
      feed,
      locale,
      (point) => {
        const geo = roadGeographic(point, crs);
        if (zoomView) {
          const at = map
              .project([geo.latitude, geo.longitude], zoomView.zoom)
              .subtract(map.project(zoomView.center, zoomView.zoom)),
            size = map.getSize();
          return { x: at.x + size.x / 2, y: at.y + size.y / 2, visible: true };
        }
        const at = map.latLngToContainerPoint([geo.latitude, geo.longitude]);
        return { x: at.x, y: at.y, visible: true };
      },
      () => live.current.interactive,
      (id) => live.current.onRoad?.(id),
      (point) => {
        const geo = roadGeographic(point, crs);
        stopCamera(map);
        map.setView([geo.latitude, geo.longitude], Math.max(map.getZoom(), POINT_ZOOM), {
          animate: !matchMedia('(prefers-reduced-motion: reduce)').matches
        });
      },
      onDevice ? (id) => live.current.onDevice?.(id) : undefined,
      () => live.current.selectedId ?? null,
      selfId
    );
    runtime.current = overlay;
    const finish = () => {
      cancelAnimationFrame(settleFrame);
      settleFrame = 0;
      zoomView = null;
      overlay.setZooming(false);
    };
    // Reframing a hidden/resized map can interrupt zoom without a matching zoomend.
    // Release the screen overlay when Leaflet's own transition ends, also on a new drag.
    const settle = () => {
      if (map.getPane('mapPane')?.classList.contains('leaflet-zoom-anim')) settleFrame = requestAnimationFrame(settle);
      else finish();
    };
    const animate = (event: LeafletZoomAnimEvent) => {
      cancelAnimationFrame(settleFrame);
      zoomView = event;
      overlay.setZooming(true);
      settleFrame = requestAnimationFrame(settle);
    };
    map.on('zoomanim', animate);
    map.on('zoomend moveend dragstart viewreset', finish);
    map.on('move zoom resize', overlay.update);
    return () => {
      cancelAnimationFrame(settleFrame);
      map.off('zoomanim', animate);
      map.off('zoomend moveend dragstart viewreset', finish);
      map.off('move zoom resize', overlay.update);
      overlay.dispose();
      runtime.current = null;
    };
  }, [map, feed, locale, selfId, crs]);
  useEffect(() => {
    runtime.current?.update();
  }, [interactive, selectedId]);
  useEffect(() => {
    runtime.current?.setHeading(heading);
  }, [heading, feed, selfId, locale, map]);
  return null;
}
