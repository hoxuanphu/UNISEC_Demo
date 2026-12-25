import type L from 'leaflet';

type ZoomAnimation = { _animatingZoom?: boolean; _onZoomTransitionEnd?: () => void };

/**
 * Finish any camera movement so the next setView or fitBounds takes effect.
 * Leaflet's own stop() leaves a zoom animation running, and Leaflet silently
 * drops every view change requested during one, even with `animate: false`.
 */
export function stopCamera(map: L.Map): void {
  map.stop();
  const zoom = map as unknown as ZoomAnimation;
  if (zoom._animatingZoom) zoom._onZoomTransitionEnd?.();
}
