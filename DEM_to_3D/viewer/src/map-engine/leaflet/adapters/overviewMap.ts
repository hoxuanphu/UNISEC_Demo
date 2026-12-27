import { createProjector } from '../../../geo/projection/projector';
import {
  imagerySource,
  localMapSource,
  overviewBounds,
  panelFitPadding,
  type MapBoundsTuple,
  type MapCoverageLayers,
  type MapRescueCoverage,
  type ViewControls
} from '../../core';
import * as leaflet from 'leaflet';
import {
  addCoverageFog,
  createLeafletEngine,
  stopCamera,
  type LeafletLatLng,
  type LeafletMap,
  type LeafletMouseEvent
} from '../LeafletEngine';

export type OverviewMapOptions = {
  mainMap: LeafletMap | null;
  viewApi: ViewControls | null;
  raster: { url: string; bounds: MapBoundsTuple };
  area: ReadonlyArray<[number, number]>;
  contextPoints: ReadonlyArray<[number, number]>;
  basemapEnabled: boolean;
  crs?: string;
  coverage?: MapRescueCoverage;
  getLayers: () => MapCoverageLayers;
  onNavigate?: (point: { x: number; y: number }) => void;
  onOutsideData: (outside: boolean) => void;
};

/** Leaflet adapter for the synchronized 2D/3D overview minimap and rescue coverage fog. */
export function mountOverviewMap(
  surface: HTMLElement,
  container: HTMLElement,
  options: OverviewMapOptions
): {
  redrawFog: () => void;
  dispose: () => void;
} {
  let disposed = false;
  const projector = createProjector(options.crs ?? 'EPSG:32648');
  const latLng = (point: { x: number; y: number }) => {
    const g = projector.toGeographic(point);
    return leaflet.latLng(g.latitude, g.longitude);
  };
  const main = options.mainMap;
  const viewApi = options.viewApi;

  const engine = createLeafletEngine(surface, {
    zoomControl: false,
    attributionControl: false,
    dragging: false,
    scrollWheelZoom: false,
    doubleClickZoom: false,
    boxZoom: false,
    keyboard: false,
    touchZoom: false,
    zoomSnap: 0,
    fadeAnimation: false,
    zoomAnimation: false
  });
  const overview = engine.map;

  leaflet.DomEvent.disableClickPropagation(container);
  leaflet.DomEvent.disableScrollPropagation(container);

  overview.createPane('overview-raster').style.zIndex = '150';
  leaflet
    .imageOverlay(options.raster.url, options.raster.bounds, { interactive: false, pane: 'overview-raster' })
    .addTo(overview);

  const local = localMapSource();
  const localBounds =
    local && leaflet.latLngBounds([local.bounds[1], local.bounds[0]], [local.bounds[3], local.bounds[2]]);
  const navigable = (options.basemapEnabled && localBounds) || leaflet.latLngBounds(options.raster.bounds);

  if (options.basemapEnabled) {
    leaflet
      .tileLayer(imagerySource.url, {
        maxNativeZoom: imagerySource.maxNativeZoom,
        maxZoom: 19,
        noWrap: true,
        ...(localBounds ? { bounds: localBounds, errorTileUrl: '/offline-map/blank.webp' } : {})
      })
      .addTo(overview);
  }
  if (options.area.length) {
    leaflet
      .polygon([...options.area], { fill: false, color: '#e7f0f8', weight: 1, dashArray: '3 3', interactive: false })
      .addTo(overview);
  }

  const extent = main
    ? leaflet
        .rectangle(main.getBounds(), {
          className: 'overview-extent',
          color: '#ffffff',
          weight: 1.5,
          fillColor: '#197663',
          fillOpacity: 0.16,
          interactive: false
        })
        .addTo(overview)
    : null;

  const footprint =
    !main && viewApi?.getVisibleArea
      ? leaflet
          .polygon([], {
            className: 'overview-extent',
            color: '#fff',
            weight: 2,
            fillColor: '#70b5e4',
            fillOpacity: 0.1,
            interactive: false
          })
          .addTo(overview)
      : null;

  const selection = leaflet.circleMarker([0, 0], {
    className: 'overview-selected',
    radius: 9,
    color: '#fff',
    weight: 3,
    fillColor: '#2181cc',
    fillOpacity: 0.25,
    interactive: false
  });

  const points: Array<[number, number]> = [
    ...options.contextPoints,
    ...options.area,
    ...(options.coverage?.focus.map((point) => {
      const at = latLng(point);
      return [at.lat, at.lng] as [number, number];
    }) ?? [])
  ];
  const context = leaflet.latLngBounds(
    (overviewBounds(points) ?? options.raster.bounds).map((point) => leaflet.latLng(point[0], point[1]))
  );
  const contextCorners: Array<[number, number]> = [
    [context.getSouth(), context.getWest()],
    [context.getNorth(), context.getEast()]
  ];

  leaflet.control.scale({ imperial: false, maxWidth: 80 }).addTo(overview);
  const fog = options.coverage
    ? addCoverageFog(overview, latLng, options.coverage.spots, options.getLayers, options.coverage.rescued)
    : null;

  let fogFrame = 0;
  let lastFootprint: ReadonlyArray<{ x: number; y: number }> | undefined;
  let frame = 0;
  let fitted = '';

  const update = () => {
    frame = 0;
    if (disposed || typeof overview.getZoom() !== 'number' || !overview.getPane('overlayPane')) return;
    if (main) extent?.setBounds(main.getBounds());
    const visible = viewApi?.getVisibleArea?.();
    if (footprint && visible !== lastFootprint) {
      const bounds = overview.getPixelBounds();
      const inset = new leaflet.Bounds(bounds.min!.add([3, 3]), bounds.max!.subtract([3, 3]));
      const clipped = leaflet.PolyUtil.clipPolygon(
        (visible ?? []).map((point) => overview.project(latLng(point))),
        inset
      );
      footprint.setLatLngs(clipped.map((point) => overview.unproject(point)));
      lastFootprint = visible;
    }
    const selected = options.coverage?.selected?.();
    if (selected) {
      selection.setLatLng(latLng(selected.point));
      if (!overview.hasLayer(selection)) selection.addTo(overview);
      selection.bringToFront();
      selection.getElement()?.setAttribute('aria-label', selected.label);
    } else {
      selection.remove();
    }
    overview.getPane('overlayPane')!.style.zIndex = '460';
  };

  const schedule = () => {
    if (!disposed && !frame) frame = requestAnimationFrame(update);
  };

  const fit = () => {
    if (disposed) return;
    if (!surface.clientWidth || !surface.clientHeight) return;
    overview.invalidateSize({ pan: false });
    const visible = main
      ? [main.getBounds().getSouthWest(), main.getBounds().getNorthEast()]
      : (viewApi?.getVisibleArea?.() ?? []).map(latLng);
    const bounds = overviewBounds(
      contextCorners,
      visible.map((at) => [at.lat, at.lng])
    );
    const signature = JSON.stringify([surface.clientWidth, surface.clientHeight, bounds]);
    if (bounds && signature !== fitted) {
      fitted = signature;
      overview.fitBounds(leaflet.latLngBounds(bounds.map((point) => leaflet.latLng(point[0], point[1]))), {
        padding: [14, 14],
        animate: false
      });
    }
    lastFootprint = undefined;
    schedule();
  };

  const unsubscribeCoverage =
    options.coverage?.subscribe(() => {
      if (!fogFrame) {
        fogFrame = requestAnimationFrame(() => {
          fogFrame = 0;
          fog?.draw();
          update();
        });
      }
    }) ?? (() => undefined);

  let center = context.getCenter();
  const pan = (at: LeafletLatLng) => {
    if ((!main || localBounds || !options.basemapEnabled) && !navigable.contains(at)) {
      options.onOutsideData(true);
      return;
    }
    options.onOutsideData(false);
    center = at;
    if (main) {
      const bounds = main.getContainer().getBoundingClientRect();
      const padding = panelFitPadding(bounds, container.getBoundingClientRect());
      const offset = leaflet.point(
        (padding.paddingBottomRight[0] - padding.paddingTopLeft[0]) / 2,
        (padding.paddingBottomRight[1] - padding.paddingTopLeft[1]) / 2
      );
      stopCamera(main);
      main.panTo(main.unproject(main.project(at).add(offset)), { animate: false });
    } else {
      options.onNavigate?.(projector.toProjected(at.lat, at.lng));
    }
  };

  const navigate = (event: LeafletMouseEvent) => pan(event.latlng);
  const keyboard = (event: KeyboardEvent) => {
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pan(context.getCenter());
    } else if (delta) {
      event.preventDefault();
      const at = main?.getCenter() ?? center;
      const view = main?.getBounds() ?? context;
      pan(
        leaflet.latLng(
          at.lat + delta[1] * (view.getNorth() - view.getSouth()) * 0.2,
          at.lng + delta[0] * (view.getEast() - view.getWest()) * 0.2
        )
      );
    }
  };

  surface.addEventListener('keydown', keyboard);
  main?.on('move zoom resize', schedule);
  main?.on('moveend zoomend', fit);
  const stopView = viewApi?.subscribeView?.(fit);
  engine.on('click', (event) => navigate(event as LeafletMouseEvent));
  const resize = new ResizeObserver(fit);
  resize.observe(surface);
  fit();
  update();

  return {
    redrawFog() {
      fog?.draw();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(fogFrame);
      unsubscribeCoverage();
      stopView?.();
      fog?.dispose();
      resize.disconnect();
      surface.removeEventListener('keydown', keyboard);
      main?.off('move zoom resize', schedule);
      main?.off('moveend zoomend', fit);
      leaflet.DomEvent.off(container);
      engine.dispose();
    }
  };
}
