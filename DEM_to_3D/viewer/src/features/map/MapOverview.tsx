import { translator } from '../../shared/i18n/translate';
import { stopCamera } from './stopCamera';
import { useMapSurfaceClearance } from './useMapSurfaceClearance';
import { useFloatingPanel } from '../../shared/hooks/useFloatingPanel';
import { openMapSurface, useMapSurface } from './mapSurfaces';
import { localMapSource } from './localMapSource';
import { imagerySource } from './imagerySource';
import { panelFitPadding } from './panelFitPadding';
import { overviewBounds } from './overviewBounds';
import { useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import * as L from 'leaflet';
import type { Locale } from '../../types/dear';
import { UiIcon } from '../../shared/ui/UiIcon';
import { createRaster2d, type Raster2D } from './raster2d';
import { hasGrid, type MapTerrain } from '../../types/terrain';
import type { ViewControls, RescueCoverage } from './mapContracts';
import { addCoverageFog } from './coverageFog';
import { defaultCoverageLayers, unreachedNeeds, type CoverageLayers } from '../presence/rescueCoverage';
import { roadProjected, roadGeographic } from '../../geo/projection';
import './map-overview.css';

type Props = {
  mapRef?: MutableRefObject<L.Map | null>;
  raster?: Raster2D | null;
  terrain?: MapTerrain;
  imageUrl?: string;
  onNavigate?: (point: { x: number; y: number }) => void;
  viewControlRef?: MutableRefObject<ViewControls | null>;
  viewVersion?: number;
  enabled: boolean;
  onActivate?: () => void;
  locale: Locale;
  area?: Array<[number, number]>;
  contextPoints?: Array<[number, number]>;
  basemapEnabled?: boolean;
  /** Recorded rescue positions and tracks within the operational context. */
  coverage?: RescueCoverage;
};

const emptyArea: Array<[number, number]> = [];
const noSubscription = () => () => undefined;
const latLng = (point: { x: number; y: number }) => {
  const g = roadGeographic(point);
  return L.latLng(g.latitude, g.longitude);
};

/** Local overview: reuses the raster and tracks the actual 2D map bounds. With rescue coverage it
 * also shows where teams have been and who still waits, each as a layer that can be switched. */
export function MapOverview({
  mapRef,
  raster: providedRaster,
  terrain,
  imageUrl,
  onNavigate,
  viewControlRef,
  viewVersion,
  enabled,
  onActivate,
  locale,
  area = emptyArea,
  contextPoints = emptyArea,
  basemapEnabled = true,
  coverage
}: Props): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);

  const [generatedRaster, setGeneratedRaster] = useState<Raster2D | null>(null);
  const [rasterError, setRasterError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const generatedSource = useRef<{ terrain: MapTerrain; imageUrl?: string } | null>(null);
  const raster = providedRaster ?? generatedRaster;
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  // The 3D workspace loads the same local overview raster only on opening.
  useEffect(() => {
    if (
      providedRaster ||
      !hasGrid(terrain) ||
      !enabled ||
      !expanded ||
      (generatedSource.current?.terrain === terrain && generatedSource.current.imageUrl === imageUrl)
    )
      return;
    setGeneratedRaster(null);
    const controller = new AbortController();
    setRasterError(false);
    void createRaster2d(terrain, imageUrl, true, false, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          generatedSource.current = { terrain, imageUrl };
          setGeneratedRaster(value);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setRasterError(true);
      });
    return () => controller.abort();
  }, [providedRaster, terrain, imageUrl, enabled, expanded, attempt]);
  const [large, setLarge] = useState(false);
  const [outsideData, setOutsideData] = useState(false);
  // The legend or a detail panel opening folds the overview to its button.
  useMapSurface('overview', () => {
    setExpanded(false);
    setLarge(false);
  });
  const [layers, setLayers] = useState<CoverageLayers>(defaultCoverageLayers);
  const shownLayers = coverage?.layers ?? layers;
  const layersRef = useRef(shownLayers);
  layersRef.current = shownLayers;
  const fogRef = useRef<{ draw: () => void } | null>(null);
  const root = useRef<HTMLElement>(null),
    host = useRef<HTMLDivElement>(null);
  // Folded, the overview goes home to its corner and opens from there again. A position dragged
  // for the open map never strands the pill, or an open map sized from it, mid-screen.
  const floating = useFloatingPanel(root, 'overview-map-v2', enabled && !!(raster || terrain), 'fit', !expanded);
  const autoCompact = useMapSurfaceClearance(root, enabled, expanded, large, !!raster);
  useEffect(() => {
    const node = root.current,
      area = node?.closest('.map-area');
    if (!node || !area || !enabled) return;
    const legend = area.querySelector<HTMLElement>('.map-bottom-bar');
    const arrange = () => {
      if (node.dataset.floating === 'true') {
        node.style.removeProperty('bottom');
        return;
      }
      const bounds = area.getBoundingClientRect(),
        key = legend?.getBoundingClientRect(),
        own = node.getBoundingClientRect();
      const requestedWidth = expanded ? Math.min(large ? 600 : coverage ? 248 : 176, bounds.width - 32) : own.width;
      // Rise above the legend only when the two share columns; docked at the right they rarely do.
      const shared = key && key.width && key.height && key.left < own.right && own.right - requestedWidth < key.right;
      const bottom = shared ? Math.max(48, bounds.bottom - key.top + 12) : 48;
      const toolbar = area.querySelector<HTMLElement>('.map-tools')?.getBoundingClientRect();
      const top = toolbar ? Math.max(64, toolbar.bottom - bounds.top + 12) : 64;
      node.style.bottom = `${bottom}px`;
      node.style.setProperty('--overview-space', `${Math.max(120, bounds.height - bottom - top)}px`);
    };
    const observer = new ResizeObserver(arrange);
    observer.observe(area);
    if (legend) observer.observe(legend);
    area.addEventListener('dear:map-layout', arrange);
    arrange();
    return () => {
      observer.disconnect();
      area.removeEventListener('dear:map-layout', arrange);
    };
  }, [enabled, expanded, large, raster]);

  const t = translator(locale);
  const accessCounts = useSyncExternalStore(coverage?.subscribe ?? noSubscription, () => {
    const spots = coverage?.spots() ?? [];
    return JSON.stringify([unreachedNeeds(spots), spots.filter((spot) => spot.kind === 'unverified').length]);
  });
  const [waiting, unverified] = JSON.parse(accessCounts) as [number, number];
  const accessSummary = [
    waiting ? t(`${waiting} điểm chờ tiếp cận`, `${waiting} awaiting access`) : '',
    unverified ? t(`${unverified} điểm chưa xác minh`, `${unverified} unverified`) : ''
  ]
    .filter(Boolean)
    .join(', ');
  useEffect(() => {
    fogRef.current?.draw();
  }, [shownLayers]);
  useEffect(() => {
    const main = mapRef?.current,
      surface = host.current,
      container = root.current;
    if (!enabled || !expanded || !raster || (!main && !navigateRef.current) || !surface || !container) return;
    let disposed = false;
    const overview = L.map(surface, {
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
    L.DomEvent.disableClickPropagation(container);
    L.DomEvent.disableScrollPropagation(container);
    overview.createPane('overview-raster').style.zIndex = '150';
    L.imageOverlay(raster.url, raster.bounds, { interactive: false, pane: 'overview-raster' }).addTo(overview);
    const local = localMapSource();
    const localBounds = local && L.latLngBounds([local.bounds[1], local.bounds[0]], [local.bounds[3], local.bounds[2]]);
    const navigable = (basemapEnabled && localBounds) || L.latLngBounds(raster.bounds);
    // Detailed tiles sit ABOVE the prepared fallback, just as on the main map.
    if (basemapEnabled)
      L.tileLayer(imagerySource.url, {
        maxNativeZoom: imagerySource.maxNativeZoom,
        maxZoom: 19,
        noWrap: true,
        ...(localBounds ? { bounds: localBounds, errorTileUrl: '/offline-map/blank.webp' } : {})
      }).addTo(overview);
    if (area.length)
      L.polygon(area, { fill: false, color: '#e7f0f8', weight: 1, dashArray: '3 3', interactive: false }).addTo(
        overview
      );
    const extent = main
      ? L.rectangle(main.getBounds(), {
          className: 'overview-extent',
          color: '#ffffff',
          weight: 1.5,
          fillColor: '#197663',
          fillOpacity: 0.16,
          interactive: false
        }).addTo(overview)
      : null;
    const viewApi = viewControlRef?.current;
    const footprint =
      !main && viewApi?.getVisibleArea
        ? L.polygon([], {
            className: 'overview-extent',
            color: '#fff',
            weight: 2,
            fillColor: '#70b5e4',
            fillOpacity: 0.1,
            interactive: false
          }).addTo(overview)
        : null;
    const selection = L.circleMarker([0, 0], {
      className: 'overview-selected',
      radius: 9,
      color: '#fff',
      weight: 3,
      fillColor: '#2181cc',
      fillOpacity: 0.25,
      interactive: false
    });
    const points: Array<[number, number]> = [
      ...contextPoints,
      ...area,
      ...(coverage?.focus.map((point) => {
        const at = latLng(point);
        return [at.lat, at.lng] as [number, number];
      }) ?? [])
    ];
    const context = L.latLngBounds(
      (overviewBounds(points) ?? raster.bounds).map((point) => L.latLng(point[0], point[1]))
    );
    const contextCorners: Array<[number, number]> = [
      [context.getSouth(), context.getWest()],
      [context.getNorth(), context.getEast()]
    ];
    L.control.scale({ imperial: false, maxWidth: 80 }).addTo(overview);
    const fog = coverage
      ? addCoverageFog(overview, latLng, coverage.spots, () => layersRef.current, coverage.rescued)
      : null;
    fogRef.current = fog;
    let fogFrame = 0;
    const unsubscribe =
      coverage?.subscribe(() => {
        if (!fogFrame)
          fogFrame = requestAnimationFrame(() => {
            fogFrame = 0;
            fog?.draw();
            update();
          });
      }) ?? (() => undefined);
    let fitted = '';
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
        overview.fitBounds(L.latLngBounds(bounds.map((point) => L.latLng(point[0], point[1]))), {
          padding: [14, 14],
          animate: false
        });
      }
      lastFootprint = undefined;
      schedule();
    };
    let lastFootprint: ReadonlyArray<{ x: number; y: number }> | undefined;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (disposed || typeof overview.getZoom() !== 'number' || !overview.getPane('overlayPane')) return;
      if (main) extent?.setBounds(main.getBounds());
      const visible = viewApi?.getVisibleArea?.();
      if (footprint && visible !== lastFootprint) {
        const bounds = overview.getPixelBounds(),
          inset = new L.Bounds(bounds.min!.add([3, 3]), bounds.max!.subtract([3, 3]));
        const clipped = L.PolyUtil.clipPolygon(
          (visible ?? []).map((point) => overview.project(latLng(point))),
          inset
        );
        footprint.setLatLngs(clipped.map((point) => overview.unproject(point)));
        lastFootprint = visible;
      }
      const selected = coverage?.selected?.();
      if (selected) {
        selection.setLatLng(latLng(selected.point));
        if (!overview.hasLayer(selection)) selection.addTo(overview);
        selection.bringToFront();
        selection.getElement()?.setAttribute('aria-label', selected.label);
      } else selection.remove();
      // The view frame stays legible above the coverage mask.
      overview.getPane('overlayPane')!.style.zIndex = '460';
    };
    const schedule = () => {
      if (!disposed && !frame) frame = requestAnimationFrame(update);
    };
    let center = context.getCenter();
    const pan = (at: L.LatLng) => {
      if ((!main || localBounds || !basemapEnabled) && !navigable.contains(at)) {
        setOutsideData(true);
        return;
      }
      setOutsideData(false);
      center = at;
      if (main) {
        const bounds = main.getContainer().getBoundingClientRect();
        const padding = panelFitPadding(bounds, container.getBoundingClientRect());
        const offset = L.point(
          (padding.paddingBottomRight[0] - padding.paddingTopLeft[0]) / 2,
          (padding.paddingBottomRight[1] - padding.paddingTopLeft[1]) / 2
        );
        stopCamera(main);
        main.panTo(main.unproject(main.project(at).add(offset)), { animate: false });
      } else navigateRef.current?.(roadProjected(at.lat, at.lng));
    };
    const navigate = (event: L.LeafletMouseEvent) => pan(event.latlng);
    const keyboard = (event: KeyboardEvent) => {
      const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        pan(context.getCenter());
      } else if (delta) {
        event.preventDefault();
        const at = main?.getCenter() ?? center,
          view = main?.getBounds() ?? context;
        pan(
          L.latLng(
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
    overview.on('click', navigate);
    const resize = new ResizeObserver(fit);
    resize.observe(surface);
    fit();
    update();
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(fogFrame);
      unsubscribe();
      stopView?.();
      fog?.dispose();
      fogRef.current = null;
      resize.disconnect();
      surface.removeEventListener('keydown', keyboard);
      main?.off('move zoom resize', schedule);
      main?.off('moveend zoomend', fit);
      overview.off('click', navigate);
      L.DomEvent.off(container);
      overview.remove();
    };
  }, [enabled, expanded, mapRef, raster, area, contextPoints, basemapEnabled, coverage, viewControlRef, viewVersion]);
  if (!enabled || (!raster && !terrain)) return null;
  const open = expanded && !autoCompact;
  const chips: Array<[keyof CoverageLayers, string]> = [
    ['fog', t('Đội chưa tới', 'Not reached')],
    ['need', t('Cần cứu', 'Needs rescue')],
    ['unverified', t('Chưa rõ', 'Unverified')],
    ['team', t('Đội cứu hộ', 'Rescue teams')],
    ['rescued', t('Đã cứu', 'Rescued')]
  ];
  return (
    <section
      ref={root}
      className="map-overview"
      data-expanded={expanded}
      data-coverage={!!coverage || undefined}
      data-large={large || undefined}
      aria-label={t('Bản đồ tổng quan', 'Overview map')}
    >
      <div
        className="overview-head floating-panel-handle"
        {...floating}
        onDoubleClickCapture={floating.onDoubleClick}
        tabIndex={0}
        role="group"
        aria-label={t('Vị trí bản đồ tổng quan', 'Overview position')}
      >
        {open && (
          <span className="overview-title">
            <UiIcon name="area" size={15} />
            {t('Tổng quan', 'Overview')}
          </span>
        )}
        {/* Folded, the whole pill is one button: its label opens it, not only the chevron. */}
        <button
          className={open ? 'overview-toggle' : 'overview-toggle overview-open'}
          aria-expanded={open}
          aria-controls="overview-map-surface"
          aria-label={
            open ? t('Thu gọn bản đồ tổng quan', 'Hide overview map') : t('Mở bản đồ tổng quan', 'Show overview map')
          }
          onClick={() => {
            // Opening the overview replaces whatever card or detail held the map, as in a map app.
            if (!open) {
              setOutsideData(false);
              openMapSurface('overview');
              onActivate?.();
              setExpanded(true);
            } else setExpanded(false);
          }}
        >
          {!open && (
            <>
              <UiIcon name="area" size={15} />
              <span>{t('Tổng quan', 'Overview')}</span>
            </>
          )}
          <UiIcon name={open ? 'collapse' : 'expand'} size={14} />
        </button>
        {expanded && coverage && (
          <button
            className="icon-button overview-size"
            aria-pressed={large}
            aria-label={
              large
                ? t('Thu gọn bảng tổng quan', 'Smaller overview panel')
                : t('Mở rộng bảng tổng quan', 'Larger overview panel')
            }
            title={
              large
                ? t('Thu gọn bảng tổng quan', 'Smaller overview panel')
                : t('Mở rộng bảng tổng quan', 'Larger overview panel')
            }
            onClick={() => setLarge((value) => !value)}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path d={large ? 'M3 8h5V3M17 12h-5v5M8 8 2 2m10 10 6 6' : 'M12 3h5v5M8 17H3v-5M17 3l-6 6M3 17l6-6'} />
            </svg>
          </button>
        )}
      </div>
      {expanded && (
        <div
          ref={host}
          id="overview-map-surface"
          className="map-overview-surface"
          tabIndex={0}
          role="group"
          aria-label={t('Định hướng bản đồ chính', 'Navigate the main map')}
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Enter"
          title={t('Chọn vị trí trên bản đồ', 'Choose a map location')}
        >
          {!raster && (
            <p className="overview-loading" role="status">
              {rasterError ? (
                <button className="text-button" onClick={() => setAttempt((value) => value + 1)}>
                  {t('Thử lại', 'Retry')}
                </button>
              ) : (
                t('Đang tải bản đồ', 'Loading map')
              )}
            </p>
          )}
        </div>
      )}
      {expanded && coverage && (
        <div className="overview-coverage">
          {outsideData && (
            <p role="status">{t('Chọn trong vùng có dữ liệu bản đồ.', 'Choose within the available map data.')}</p>
          )}
          <p className="overview-meaning">
            <i aria-hidden="true" />
            {t('Vị trí và lộ trình đã ghi nhận của đội', 'Recorded team locations and tracks')}
          </p>
          <p className="overview-frame-key">
            <i aria-hidden="true" />
            {t('Khung đang xem trên bản đồ chính', 'Main map view')}
          </p>
          <p className={waiting ? 'is-alert' : undefined}>
            {accessSummary || t('Không còn điểm chờ xác minh tiếp cận', 'No pending access checks')}
          </p>
          {coverage.onOpenLayers ? (
            <div className="overview-key" aria-label={t('Chú giải cứu hộ', 'Rescue legend')}>
              {chips
                .filter(([key]) => shownLayers[key])
                .map(([key, label]) => (
                  <span data-layer={key} key={key}>
                    <i aria-hidden="true" />
                    {label}
                  </span>
                ))}
            </div>
          ) : (
            <fieldset aria-label={t('Lớp vùng cứu hộ', 'Coverage layers')}>
              {chips.map(([key, label]) => (
                <label key={key} data-layer={key}>
                  <input
                    type="checkbox"
                    checked={shownLayers[key]}
                    onChange={() => setLayers((value) => ({ ...value, [key]: !value[key] }))}
                  />
                  <i aria-hidden="true" />
                  {label}
                </label>
              ))}
            </fieldset>
          )}
        </div>
      )}
    </section>
  );
}
