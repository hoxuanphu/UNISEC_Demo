import type * as L from 'leaflet';
import {
  drawingLayerRank,
  mapLayerOrder,
  mapPane,
  type MapBoundsTuple,
  type MapCameraPose,
  type MapPane
} from '../core';

export type LeafletMapLike = Pick<
  L.Map,
  | 'getCenter'
  | 'getZoom'
  | 'setView'
  | 'fitBounds'
  | 'panTo'
  | 'invalidateSize'
  | 'stop'
  | 'createPane'
  | 'getPane'
  | 'on'
  | 'off'
  | 'remove'
> & { _animatingZoom?: boolean; _onZoomTransitionEnd?: () => void };

export interface LeafletEngine<TMap extends LeafletMapLike = L.Map> {
  readonly map: TMap;
  createOrderedPanes(): void;
  createPanes(panes: ReadonlyArray<readonly [string, number]>): void;
  getCamera(): MapCameraPose;
  setCamera(pose: MapCameraPose, animate?: boolean): void;
  setView(center: [number, number], zoom?: number, animate?: boolean): void;
  panTo(center: [number, number], animate?: boolean): void;
  fitBounds(bounds: MapBoundsTuple, options?: L.FitBoundsOptions): void;
  stopCamera(): void;
  on(events: string, handler: (...args: unknown[]) => void): () => void;
  observeResize(container: Element, onResize?: () => void): () => void;
  isDisposed(): boolean;
  dispose(): void;
}

/**
 * Finish any camera movement so the next setView or fitBounds takes effect.
 * Leaflet's own stop() leaves a zoom animation running, and Leaflet silently
 * drops every view change requested during one, even with `animate: false`.
 */
export function stopCamera(map: Pick<L.Map, 'stop'>): void {
  map.stop();
  const zoom = map as unknown as { _animatingZoom?: boolean; _onZoomTransitionEnd?: () => void };
  if (zoom._animatingZoom) zoom._onZoomTransitionEnd?.();
}

/**
 * Leaflet 1.9.4 leaves a 250 ms zoom completion callback pending after remove().
 * Clear this version-specific flag before teardown so that callback returns cleanly.
 */
export function removeLeafletMap(map: Pick<L.Map, 'stop' | 'remove'>): void {
  map.stop();
  const animated = map as Pick<L.Map, 'stop' | 'remove'> & { _animatingZoom?: boolean };
  if (animated._animatingZoom) animated._animatingZoom = false;
  map.remove();
}

/** Build a LeafletEngine around an injected map handle (used internally and in Node unit tests). */
export function createLeafletEngineWithFactory<TMap extends LeafletMapLike>(map: TMap): LeafletEngine<TMap> {
  let disposed = false;
  const cleanups: Array<() => void> = [];

  return {
    map,
    createOrderedPanes() {
      for (const name of Object.keys(mapLayerOrder) as MapPane[]) {
        const pane = map.getPane(mapPane(name)) ?? map.createPane(mapPane(name));
        pane.style.zIndex = String(200 + drawingLayerRank(name) * 30);
      }
    },
    createPanes(panes) {
      for (const [name, zIndex] of panes) {
        const pane = map.getPane(name) ?? map.createPane(name);
        pane.style.zIndex = String(zIndex);
      }
    },
    getCamera() {
      const c = map.getCenter();
      return { center: [c.lat, c.lng], zoom: map.getZoom() };
    },
    setCamera(pose, animate = false) {
      if (disposed) return;
      stopCamera(map);
      map.setView(pose.center, pose.zoom, { animate });
    },
    setView(center, zoom, animate = false) {
      if (disposed) return;
      stopCamera(map);
      map.setView(center, zoom ?? map.getZoom(), { animate });
    },
    panTo(center, animate = false) {
      if (disposed) return;
      stopCamera(map);
      map.panTo(center, { animate });
    },
    fitBounds(bounds, options) {
      if (disposed) return;
      stopCamera(map);
      map.fitBounds(bounds, options);
    },
    stopCamera() {
      if (!disposed) stopCamera(map);
    },
    on(events, handler) {
      map.on(events, handler as L.LeafletEventHandlerFn);
      const off = () => {
        map.off(events, handler as L.LeafletEventHandlerFn);
      };
      cleanups.push(off);
      return off;
    },
    observeResize(container, onResize) {
      if (typeof ResizeObserver === 'undefined') return () => {};
      const observer = new ResizeObserver(() => {
        if (disposed) return;
        map.invalidateSize({ pan: false });
        onResize?.();
      });
      observer.observe(container);
      const disconnect = () => observer.disconnect();
      cleanups.push(disconnect);
      return disconnect;
    },
    isDisposed() {
      return disposed;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      removeLeafletMap(map);
    }
  };
}
