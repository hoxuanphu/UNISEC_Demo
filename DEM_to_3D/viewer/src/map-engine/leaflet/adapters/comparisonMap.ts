import { landslideAreaOf } from '../../../domain/landslides/landslideAreas';
import type { GeometryRecord } from '../../../geo/vector/types';
import {
  basemapTileOptions,
  imagerySource,
  landslideAreaStyle,
  type MapBoundsTuple,
  type MapCameraPose
} from '../../core';
import * as leaflet from 'leaflet';
import { createLeafletEngine, retryTileErrors, type LeafletLayerGroup } from '../LeafletEngine';

export type ComparisonImageLayer = {
  url: string;
  bounds: MapBoundsTuple;
};

/**
 * Leaflet adapter for GeoTIFF swipe comparison dialog (`ImageCompareDialog`).
 * Keeps independent pan/zoom state, updates divider clip cleanly, and detaches all listeners on close.
 */
export function mountImageCompareMap(
  container: HTMLElement,
  pair: { before: ComparisonImageLayer; after: ComparisonImageLayer },
  initialPosition = 50
): {
  setPosition: (percent: number) => void;
  getCamera: () => MapCameraPose;
  dispose: () => void;
} {
  let position = initialPosition;
  const engine = createLeafletEngine(container, {
    attributionControl: false,
    minZoom: 7,
    maxZoom: 19,
    zoomSnap: 0.25
  });
  const { map } = engine;
  leaflet.imageOverlay(pair.after.url, pair.after.bounds, { interactive: false }).addTo(map);
  const before = leaflet
    .imageOverlay(pair.before.url, pair.before.bounds, { interactive: false, zIndex: 2 })
    .addTo(map);
  const a = pair.before.bounds;
  const b = pair.after.bounds;
  map.fitBounds(
    [
      [Math.max(a[0][0], b[0][0]), Math.max(a[0][1], b[0][1])],
      [Math.min(a[1][0], b[1][0]), Math.min(a[1][1], b[1][1])]
    ],
    { padding: [24, 24] }
  );

  const applyClip = () => {
    const element = before.getElement();
    if (!element) return;
    const imageRect = element.getBoundingClientRect();
    const mapRect = container.getBoundingClientRect();
    const cut = mapRect.left + (mapRect.width * position) / 100;
    element.style.clipPath = `inset(0 ${Math.max(0, Math.min(imageRect.width, imageRect.right - cut))}px 0 0)`;
  };
  before.on('load', applyClip);
  engine.on('move zoom zoomend resize', applyClip);
  engine.observeResize(container, applyClip);
  applyClip();

  return {
    setPosition(next) {
      position = next;
      applyClip();
    },
    getCamera: () => engine.getCamera(),
    dispose() {
      before.off('load', applyClip);
      engine.dispose();
    }
  };
}

export type PreparedCompareViewState = {
  position: number;
  mode: 'swipe' | 'blink';
  frame: 'before' | 'after';
};

export type PreparedCompareImageItem = {
  url: string;
  bounds: MapBoundsTuple;
  pane: 'comparison-before' | 'comparison-after';
  alt: string;
};

/**
 * Leaflet adapter for prepared optical/SAR comparison (`PreparedImageryComparison`).
 * Supports independent pan/zoom, hold-frame camera persistence, swipe/blink pane masks and KML overlays.
 */
export function mountPreparedCompareMap(
  container: HTMLElement,
  options: {
    records: readonly GeometryRecord[];
    selected?: GeometryRecord;
    initialView?: MapCameraPose | null;
    sarCommonBounds?: MapBoundsTuple;
    fallbackBounds?: MapBoundsTuple;
    initialState: PreparedCompareViewState;
  }
): {
  setMask: (state: PreparedCompareViewState) => void;
  loadImages: (items: readonly PreparedCompareImageItem[], signal: AbortSignal) => Promise<void>;
  clearImages: () => void;
  getCamera: () => MapCameraPose;
  dispose: () => void;
} {
  let state = options.initialState;
  const engine = createLeafletEngine(container, {
    attributionControl: false,
    zoomControl: false,
    maxZoom: 19
  });
  const { map } = engine;
  leaflet.control.zoom({ position: 'topright' }).addTo(map);
  retryTileErrors(
    leaflet.tileLayer(imagerySource.url, {
      maxNativeZoom: imagerySource.maxNativeZoom,
      maxZoom: 19,
      noWrap: true,
      crossOrigin: 'anonymous',
      ...basemapTileOptions
    })
  ).addTo(map);

  const beforePane = map.createPane('comparison-before');
  beforePane.style.zIndex = '310';
  const afterPane = map.createPane('comparison-after');
  afterPane.style.zIndex = '300';
  const vectorsPane = map.createPane('comparison-extents');
  vectorsPane.style.zIndex = '410';

  const applyMask = () => {
    if (engine.isDisposed()) return;
    if (state.mode === 'blink') {
      beforePane.style.clip = '';
      afterPane.style.clip = '';
      beforePane.style.visibility = state.frame === 'before' ? '' : 'hidden';
      afterPane.style.visibility = state.frame === 'after' ? '' : 'hidden';
      return;
    }
    beforePane.style.visibility = '';
    afterPane.style.visibility = '';
    const origin = map.containerPointToLayerPoint(leaflet.point(0, 0));
    const size = map.getSize();
    const divider = origin.x + (size.x * state.position) / 100;
    beforePane.style.clip = `rect(${origin.y}px,${divider}px,${origin.y + size.y}px,${origin.x}px)`;
    afterPane.style.clip = `rect(${origin.y}px,${origin.x + size.x}px,${origin.y + size.y}px,${divider}px)`;
  };

  engine.on('move zoom resize', applyMask);

  const all = leaflet.featureGroup();
  for (const record of options.records.filter((r) => r.visible && landslideAreaOf(r))) {
    const area = landslideAreaOf(record)!;
    leaflet
      .geoJSON(record.feature, {
        pane: 'comparison-extents',
        interactive: false,
        style: { ...landslideAreaStyle(area, record.id === options.selected?.id), fillOpacity: 0 }
      })
      .addTo(all);
  }
  all.addTo(map);

  const fit = options.selected ? leaflet.geoJSON(options.selected.feature).getBounds() : all.getBounds();
  if (options.initialView) {
    engine.setCamera(options.initialView, false);
  } else if (options.sarCommonBounds && !options.selected) {
    map.fitBounds(leaflet.latLngBounds(options.sarCommonBounds), { padding: [24, 24], maxZoom: 17 });
  } else if (fit.isValid()) {
    map.fitBounds(fit, { padding: [60, 60], maxZoom: 17 });
  } else if (options.fallbackBounds) {
    map.fitBounds(options.fallbackBounds);
  }

  applyMask();
  engine.observeResize(container, applyMask);

  let activeImages: LeafletLayerGroup | null = null;

  return {
    setMask(next) {
      state = next;
      applyMask();
    },
    async loadImages(items, signal) {
      activeImages?.remove();
      if (engine.isDisposed()) return;
      const group = leaflet.layerGroup().addTo(map);
      activeImages = group;
      await Promise.all(
        items.map(
          (item) =>
            new Promise<void>((resolve, reject) => {
              const image = leaflet.imageOverlay(item.url, item.bounds, {
                pane: item.pane,
                interactive: false,
                alt: item.alt
              });
              const cleanup = () => {
                image.off('load', loaded);
                image.off('error', failed);
                signal.removeEventListener('abort', aborted);
              };
              const loaded = () => {
                cleanup();
                resolve();
              };
              const failed = () => {
                cleanup();
                reject(new Error('Image decode failed'));
              };
              const aborted = () => {
                cleanup();
                reject(signal.reason);
              };
              image.on('load', loaded).on('error', failed);
              signal.addEventListener('abort', aborted, { once: true });
              image.addTo(group);
            })
        )
      );
    },
    clearImages() {
      activeImages?.remove();
      activeImages = null;
    },
    getCamera: () => engine.getCamera(),
    dispose() {
      activeImages?.remove();
      activeImages = null;
      engine.dispose();
    }
  };
}
