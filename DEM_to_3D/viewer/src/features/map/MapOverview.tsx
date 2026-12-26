import { translator } from '../../shared/i18n/translate';
import { useMapSurfaceClearance } from './useMapSurfaceClearance';
import { useFloatingPanel } from '../../shared/hooks/useFloatingPanel';
import { openMapSurface, useMapSurface } from './mapSurfaces';
import { useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import { mountOverviewMap, type LeafletMap } from '../../map-engine/leaflet';
import type { Locale } from '../../types/dear';
import { UiIcon } from '../../shared/ui/UiIcon';
import { createRaster2d, type Raster2D } from './raster2d';
import { hasGrid, type MapTerrain } from '../../types/terrain';
import type { ViewControls, RescueCoverage } from './mapContracts';
import { defaultCoverageLayers, unreachedNeeds, type CoverageLayers } from '../presence/rescueCoverage';
import './map-overview.css';

type Props = {
  mapRef?: MutableRefObject<LeafletMap | null>;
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
  const overviewHandle = useRef<ReturnType<typeof mountOverviewMap> | null>(null);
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
    overviewHandle.current?.redrawFog();
  }, [shownLayers]);
  useEffect(() => {
    const main = mapRef?.current ?? null,
      surface = host.current,
      container = root.current;
    if (!enabled || !expanded || !raster || (!main && !navigateRef.current) || !surface || !container) return;
    const mounted = mountOverviewMap(surface, container, {
      mainMap: main,
      viewApi: viewControlRef?.current ?? null,
      raster,
      area,
      contextPoints,
      basemapEnabled,
      coverage,
      getLayers: () => layersRef.current,
      onNavigate: (point) => navigateRef.current?.(point),
      onOutsideData: setOutsideData
    });
    overviewHandle.current = mounted;
    return () => {
      overviewHandle.current = null;
      mounted.dispose();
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
