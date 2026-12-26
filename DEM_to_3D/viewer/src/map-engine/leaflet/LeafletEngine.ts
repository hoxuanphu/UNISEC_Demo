import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { roadCondition } from '../../domain/roads/roadConditions';
import { cautionDash, cautionWidth, guidedRouteStyle, roadColors, roadStroke } from '../../terrain/roadStyle';
import type { RoadSegment } from '../../types/dear';
import {
  basemapTileOptions,
  contextRoadStyle,
  createCoverageCanvas,
  deferInternetDetail,
  internetDetailAvailable,
  internetImagerySource,
  LEGIBLE_AREA_PX,
  localMapSource,
  mapPane,
  noteInternetDetail,
  reconnectInternetDetail,
  type MapCoverageLayers,
  type MapCoverageSpot
} from '../core';
import {
  createLeafletEngineWithFactory,
  removeLeafletMap,
  stopCamera,
  type LeafletEngine,
  type LeafletMapLike
} from './lifecycle';

export { createLeafletEngineWithFactory, removeLeafletMap, stopCamera, type LeafletEngine, type LeafletMapLike };

export type LeafletMap = L.Map;
export type LeafletLayer = L.Layer;
export type LeafletLayerGroup = L.LayerGroup;
export type LeafletFeatureGroup = L.FeatureGroup;
export type LeafletTileLayer = L.TileLayer;
export type LeafletImageOverlay = L.ImageOverlay;
export type LeafletPolyline = L.Polyline;
export type LeafletPolygon = L.Polygon;
export type LeafletCircleMarker = L.CircleMarker;
export type LeafletMarker = L.Marker;
export type LeafletPopup = L.Popup;
export type LeafletTooltip = L.Tooltip;
export type LeafletGeoJSON = L.GeoJSON;
export type LeafletLatLng = L.LatLng;
export type LeafletLatLngTuple = L.LatLngTuple;
export type LeafletLatLngBounds = L.LatLngBounds;
export type LeafletPoint = L.Point;
export type LeafletMouseEvent = L.LeafletMouseEvent;
export type LeafletKeyboardEvent = L.LeafletKeyboardEvent;
export type LeafletZoomAnimEvent = L.ZoomAnimEvent;
export type LeafletDivIconOptions = L.DivIconOptions;
export type LeafletPathOptions = L.PathOptions;
export type LeafletCircleMarkerOptions = L.CircleMarkerOptions;
export type LeafletMapOptions = L.MapOptions;
export type LeafletLatLngExpression = L.LatLngExpression;
export type LeafletEventHandlerFn = L.LeafletEventHandlerFn;

/** Re-export Leaflet layer/geometry primitives strictly for callers routed through map-engine/leaflet. */
export const leaflet = {
  latLng: L.latLng,
  latLngBounds: L.latLngBounds,
  point: L.point,
  Bounds: L.Bounds,
  PolyUtil: L.PolyUtil,
  DomEvent: L.DomEvent,
  layerGroup: L.layerGroup,
  featureGroup: L.featureGroup,
  tileLayer: L.tileLayer,
  imageOverlay: L.imageOverlay,
  polyline: L.polyline,
  polygon: L.polygon,
  rectangle: L.rectangle,
  circle: L.circle,
  circleMarker: L.circleMarker,
  marker: L.marker,
  divIcon: L.divIcon,
  popup: L.popup,
  tooltip: L.tooltip,
  geoJSON: L.geoJSON,
  control: L.control,
  Polygon: L.Polygon,
  Path: L.Path,
  Marker: L.Marker,
  Tooltip: L.Tooltip
};

/**
 * Single authoritative entry point for creating a Leaflet map instance across the entire app.
 * Owns camera stop, ordered panes, listener tracking and safe animation teardown.
 */
export function createLeafletEngine(container: HTMLElement, options: L.MapOptions = {}): LeafletEngine<L.Map> {
  const map = L.map(container, { attributionControl: false, ...options });
  return createLeafletEngineWithFactory(map);
}

/** Retry failed tiles a few times with growing delay and cache-busting query. */
export function retryTileErrors(layer: L.TileLayer, attempts = 3): L.TileLayer {
  const timers = new Set<number>();
  layer.on('tileerror', (event: L.TileErrorEvent) => {
    const tile = event.tile as HTMLImageElement;
    const attempt = Number(tile.dataset.retry ?? 0) + 1;
    if (attempt > attempts) return;
    tile.dataset.retry = String(attempt);
    const timer = window.setTimeout(() => {
      timers.delete(timer);
      if (!tile.isConnected) return;
      const url = layer.getTileUrl(event.coords);
      tile.src = `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}`;
    }, 600 * attempt);
    timers.add(timer);
  });
  layer.on('remove', () => {
    timers.forEach((timer) => window.clearTimeout(timer));
    timers.clear();
  });
  return layer;
}

/** The local base is never removed. Web imagery refines every scale in the background. */
export function addInternetDetail(map: L.Map) {
  const local = localMapSource();
  if (!local) return { dispose: () => {}, setOpacity: (_value: number) => {} };
  const pane = map.getPane('internet-detail') ?? map.createPane('internet-detail');
  pane.style.zIndex = '201';
  pane.classList.add('internet-detail-pane');
  let layer: L.TileLayer | null = null,
    opacity = 1;
  const remove = () => {
    layer?.remove();
    layer = null;
  };
  const sync = () => {
    if (!internetDetailAvailable()) {
      remove();
      return;
    }
    if (layer) return;
    layer = L.tileLayer(internetImagerySource.url, {
      minZoom: 0,
      maxNativeZoom: internetImagerySource.maxNativeZoom,
      maxZoom: 19,
      pane: 'internet-detail',
      noWrap: true,
      crossOrigin: 'anonymous',
      opacity,
      ...basemapTileOptions
    });
    layer.on('tileload', noteInternetDetail);
    const current = layer;
    layer.on('tileerror', () => {
      deferInternetDetail();
      queueMicrotask(() => {
        if (layer === current) remove();
      });
    });
    layer.addTo(map);
  };
  const online = () => {
    reconnectInternetDetail();
    sync();
  };
  window.addEventListener('online', online);
  window.addEventListener('offline', remove);
  map.on('zoomend moveend', sync);
  sync();
  return {
    setOpacity(value: number) {
      opacity = value;
      layer?.setOpacity(value);
    },
    dispose() {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', remove);
      map.off('zoomend moveend', sync);
      remove();
    }
  };
}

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

type ProjectedPoint = { x: number; y: number };

export function addCoverageFog(
  map: L.Map,
  toLatLng: (point: ProjectedPoint) => L.LatLng | null,
  spots: () => readonly MapCoverageSpot[],
  layers: () => MapCoverageLayers,
  rescued: () => readonly ProjectedPoint[],
  signals = true
) {
  const painter = createCoverageCanvas(
    map.getContainer(),
    (point) => {
      if (typeof map.getZoom() !== 'number') return null;
      const at = toLatLng(point);
      return at ? map.latLngToContainerPoint(at) : null;
    },
    spots,
    layers,
    rescued,
    signals,
    signals ? 0.6 : 0.32
  );
  const name = signals ? 'dear-coverage-signals' : 'dear-rescue-coverage';
  const pane = map.getPane(name) ?? map.createPane(name);
  pane.style.zIndex = signals ? '450' : '250';
  pane.style.pointerEvents = 'none';
  pane.append(painter.element);
  const draw = () => {
    if (typeof map.getZoom() !== 'number') return;
    const offset = map.containerPointToLayerPoint([0, 0]);
    painter.element.style.transform = `translate(${offset.x}px,${offset.y}px)`;
    painter.draw();
  };
  map.on('load move zoom resize viewreset', draw);
  draw();
  return {
    draw,
    dispose: () => {
      map.off('load move zoom resize viewreset', draw);
      painter.dispose();
    }
  };
}

const guidedCasing = (warning: boolean): L.PathOptions => {
  const style = guidedRouteStyle(warning);
  return { color: style.rim, weight: style.rimWidth, opacity: 1, lineCap: 'round', lineJoin: 'round' };
};

export function addRoadLayers({
  road,
  points,
  layer,
  selected,
  inspected,
  warning,
  imagery,
  networkOpacity,
  onSelect,
  resident = false,
  sourceId = road.id,
  contextZoom,
  zoom = 15
}: {
  road: RoadSegment;
  points: L.LatLng[];
  layer: L.LayerGroup;
  selected: boolean;
  inspected: boolean;
  warning: boolean;
  imagery: boolean;
  networkOpacity: number;
  onSelect: () => void;
  resident?: boolean;
  sourceId?: string;
  contextZoom?: number;
  zoom?: number;
}) {
  const pane = mapPane(warning ? 'roadStatus' : selected ? 'route' : 'roads');
  const guided = selected && road.status !== 'blocked';
  const condition = roadCondition(road);
  const color = guided
    ? guidedRouteStyle(warning).line
    : warning
      ? roadColors[condition === 'blocked' ? 'blocked' : 'uncertain']
      : selected
        ? roadColors.selected
        : resident
          ? roadColors.alternative
          : imagery
            ? roadColors.networkImagery
            : roadColors.networkTerrain;
  const weight = guided
    ? 5
    : warning
      ? condition === 'blocked'
        ? roadStroke.blocked
        : inspected
          ? roadStroke.caution
          : cautionWidth(zoom)
      : selected || inspected
        ? roadStroke.emphasis
        : roadStroke.normal;
  const opacity =
    resident && !selected && !inspected
      ? road.status === 'blocked' && warning
        ? 0.9
        : warning
          ? 0.55
          : networkOpacity
      : selected || inspected || warning
        ? 1
        : networkOpacity;
  const casingColor =
    condition === 'blocked' && warning
      ? roadColors.neutralCasing
      : inspected
        ? roadColors.inspectedCasing
        : selected && !warning
          ? roadColors.selectedCasing
          : roadColors.neutralCasing;
  const casing = L.polyline(points, {
    pane,
    color: casingColor,
    weight: weight + (inspected ? roadStroke.inspectedCasing : roadStroke.casing),
    opacity: opacity * 0.8,
    interactive: false
  }).addTo(layer);
  const context =
    contextZoom === undefined || selected
      ? null
      : contextRoadStyle(road, contextZoom, imagery, warning, inspected, networkOpacity);
  if (context) casing.setStyle({ color: context.casing, weight: context.casingWidth, opacity: context.opacity * 0.7 });
  if (guided) {
    casing.setStyle(guidedCasing(warning));
  }
  const stroke = L.polyline(points, {
    pane,
    color,
    weight,
    opacity,
    interactive: false,
    className: selected ? 'map-road-route-line' : 'map-road-network-line',
    lineJoin: 'round',
    ...(warning && condition !== 'blocked' && !guided ? cautionDash : { lineCap: 'round' })
  }).addTo(layer);
  stroke.getElement()?.setAttribute('data-road-status', road.status);
  stroke.getElement()?.setAttribute('data-road-stroke', sourceId);
  stroke.getElement()?.setAttribute('data-road-condition', condition);
  if (warning) stroke.getElement()?.classList.add('road-warning-breathe');
  if (context) {
    stroke.setStyle({
      color: context.color,
      weight: context.weight,
      opacity: context.opacity,
      ...(context.dashed ? cautionDash : { dashArray: undefined })
    });
    stroke.getElement()?.classList.add('map-context-road');
  }
  const touch = window.matchMedia('(pointer: coarse)').matches;
  const target = L.polyline(points, {
    pane,
    color: 'transparent',
    weight: touch ? 24 : 16,
    opacity: 1,
    bubblingMouseEvents: false,
    className: 'map-road-target'
  }).addTo(layer);
  target.getElement()?.setAttribute('data-road-id', sourceId);
  if (selected) target.getElement()?.setAttribute('data-route-segment', road.id);
  target.on('click', onSelect);
  if (window.matchMedia('(hover: hover)').matches) {
    target.on('mouseover', () =>
      casing.setStyle(
        guided && warning
          ? { ...guidedCasing(true), weight: guidedRouteStyle(true).rimWidth + 2 }
          : {
              color: condition === 'blocked' && warning ? roadColors.neutralCasing : roadColors.inspectedCasing,
              opacity: 0.85,
              weight: weight + roadStroke.inspectedCasing
            }
      )
    );
    target.on('mouseout', () =>
      casing.setStyle(
        context
          ? { color: context.casing, weight: context.casingWidth, opacity: context.opacity * 0.7 }
          : guided
            ? guidedCasing(warning)
            : {
                color: casingColor,
                opacity: opacity * 0.8,
                weight: weight + (inspected ? roadStroke.inspectedCasing : roadStroke.casing)
              }
      )
    );
  }
}

/** Labels are secondary to map controls and operational objects. */
export function positionMeasurementLabels(map: L.Map, labels: L.Tooltip[]): void {
  if (!labels.length) return;
  const container = map.getContainer(),
    bounds = container.getBoundingClientRect();
  const blocked = Array.from(
    container
      .closest('.map-area')
      ?.querySelectorAll<HTMLElement>(
        '.map-toolbar,.map-advanced-tools,.map-tools,.map-reference,.map-panel-toggle,.map-tool-panel,.map-location-panel,.map-attribution,.map-source-popover,.map-pin:not(.is-position-hidden)'
      ) ?? []
  )
    .filter((node) => node.offsetWidth && node.offsetHeight && getComputedStyle(node).visibility !== 'hidden')
    .map((node) => node.getBoundingClientRect());
  const collides = (a: DOMRect, b: DOMRect) =>
    a.left < b.right + 5 && a.right > b.left - 5 && a.top < b.bottom + 5 && a.bottom > b.top - 5;
  for (const label of labels) {
    const node = label.getElement();
    if (!node) continue;
    node.style.display = '';
    const position = label.getLatLng();
    if (!position) {
      node.style.display = 'none';
      continue;
    }
    const anchor = map.latLngToContainerPoint(position);
    let fitted = false;
    if (anchor.x >= 0 && anchor.x <= bounds.width && anchor.y >= 0 && anchor.y <= bounds.height) {
      for (const direction of ['right', 'left', 'top', 'bottom'] as const) {
        label.options.direction = direction;
        label.setLatLng(position);
        const rect = node.getBoundingClientRect();
        if (
          rect.left < bounds.left + 6 ||
          rect.right > bounds.right - 6 ||
          rect.top < bounds.top + 6 ||
          rect.bottom > bounds.bottom - 6 ||
          blocked.some((other) => collides(rect, other))
        )
          continue;
        blocked.push(rect);
        fitted = true;
        break;
      }
    }
    if (!fitted) node.style.display = 'none';
  }
}
