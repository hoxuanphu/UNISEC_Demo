import { translator } from '../../shared/i18n/translate';
import { useMapSurfaceClearance } from '../../features/map/useMapSurfaceClearance';
import { DeviceLegendSymbol } from '../../features/tracking/deviceSymbols';
import { openMapSurface, useMapSurface } from '../../features/map/mapSurfaces';
import {
  householdLegendText,
  householdStatusOrder,
  type HouseholdStatus
} from '../../features/presence/householdStatus';
import type { GeometryRecord } from '../../geo/vector/types';
import { landslideAreaOf } from '../../domain/landslides/landslideAreas';
import { landslideAreaStyle } from '../../features/landslides/landslideAppearance';
import { MapPoiSample } from '../../features/map/MapLayerSample';
import type { ObservationKind } from '../../features/observations/model';
import type { Hazard, Locale } from '../../types/dear';
import { useRef, useState, type ReactNode } from 'react';
import { useMapControlsLayout } from '../../features/map/useMapControlsLayout';
import { UiIcon } from './UiIcon';
import { roadColors } from '../../terrain/roadStyle';
import { roadStatusLabels } from '../../features/routes/roadStatus';
import type { MapSymbolName } from '../../terrain/mapSymbols';
import { RoadConditionSymbol } from '../../features/map/RoadConditionSymbol';
import '../../styles/map-controls.css';
import '../../features/map/map-legend.css';

const swatchColors: Record<string, string> = {
  selected: roadColors.selected,
  blocked: roadColors.blocked,
  uncertain: roadColors.uncertain
};

type Props = {
  onActivateMapContext?: () => void;
  panelCollapsed: boolean;
  onTogglePanel: () => void;
  locating: boolean;
  onLocation: () => void;
  locale: Locale;
  mapMode: '3d' | '2d';
  orbiting?: boolean;
  onToggleOrbit?: () => void;
  onChangeMapMode: (mode: '2d' | '3d') => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetView: () => void;
  onOpenLayers: () => void;
  onOpenGis: () => void;
  onCompareImagery?: () => void;
  layersOpen: boolean;
  layers: Record<string, boolean>;
  hasSelectedRoute: boolean;
  hazards: Hazard[];
  hasHLZData?: boolean;
  gisObservations?: ObservationKind[];
  /** Field huts the resident app places people at, every road out cut. */
  /** Statuses of the hut clusters drawn on the map, each with its own legend line. */
  householdStatuses?: readonly HouseholdStatus[];
  affectedOnly?: boolean;
  mappedAreas?: GeometryRecord[];
  timelineExpanded?: boolean;
  onToggleTimeline?: () => void;
  headerCollapsed?: boolean;
  onShowHeader?: () => void;
  hasLocationDevices?: boolean;
  journeyControl?: ReactNode;
  flyoverControl?: ReactNode;
  children?: ReactNode;
  onMeasure: () => void;
  measuring: boolean;
  onDraw: () => void;
  drawing: boolean;
};

export function MapControls({
  onActivateMapContext,
  orbiting = false,
  onToggleOrbit,
  mappedAreas = [],
  locale,
  mapMode,
  onChangeMapMode,
  onZoomIn,
  onZoomOut,
  onResetView,
  gisObservations = [],
  onOpenGis,
  onCompareImagery,
  onOpenLayers,
  layersOpen,
  layers,
  hasSelectedRoute,
  hazards,
  hasHLZData,
  hasLocationDevices,
  householdStatuses = [],
  affectedOnly,
  timelineExpanded,
  onToggleTimeline,
  headerCollapsed,
  onShowHeader,
  journeyControl,
  flyoverControl,
  children,
  onMeasure,
  measuring,
  onDraw,
  drawing,
  panelCollapsed,
  onTogglePanel,
  locating,
  onLocation
}: Props): JSX.Element {
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const toolbar = useRef<HTMLDivElement>(null);
  useMapControlsLayout(toolbar);
  const [legendExpanded, setLegendExpanded] = useState(false);
  const [legendMinimized, setLegendMinimized] = useState(true);
  // The overview or a detail panel opening folds the legend.
  useMapSurface('legend', () => setLegendMinimized(true));
  const legendRef = useRef<HTMLDivElement>(null);
  const compactLegend = useMapSurfaceClearance(
    legendRef,
    !layersOpen && !measuring && !drawing && !locating,
    !legendMinimized,
    false,
    true,
    false
  );
  const t = translator(locale);
  const routeVisible = hasSelectedRoute && layers.route;
  const legend: Array<{
    kind: string;
    label: string;
    symbol?: MapSymbolName;
    uiSymbol?: 'layers';
    fieldSymbol?: boolean;
    area?: ReturnType<typeof landslideAreaStyle>;
  }> = [];
  // The legend reads in the map's own order: who needs help, who helps, what cuts the roads, the roads, then places.
  for (const status of householdStatusOrder.filter((value) => householdStatuses.includes(value)))
    legend.push({ kind: `households-${status}`, label: t(...householdLegendText[status]) });
  if (layers.devices && hasLocationDevices)
    legend.push({ kind: 'stranded-device', label: t('Người kẹt trên đường', 'Stranded on a road') });
  if (gisObservations.includes('help'))
    legend.push({ kind: 'field-help', fieldSymbol: true, label: t('Yêu cầu cứu', 'Rescue request') });
  if (layers.devices && hasLocationDevices)
    legend.push(
      { kind: 'resident-device', label: t('Người dân', 'Residents') },
      { kind: 'rescue-device', label: t('Đội cứu hộ', 'Rescue teams') }
    );
  if (layers.landslide && hazards.some((h) => h.kind === 'landslide' && h.observation === 'reported'))
    legend.push({ kind: 'landslide', symbol: 'landslide', label: t('Điểm sạt lở', 'Reported landslide') });
  if (layers.landslide && hazards.some((h) => h.kind === 'landslide' && h.observation === 'suspected'))
    legend.push({ kind: 'suspected', symbol: 'landslide', label: t('Nghi sạt lở', 'Suspected landslide') });
  if (layers.landslide) {
    const areas = mappedAreas.flatMap((record) => {
      const area = record.visible && landslideAreaOf(record);
      return area ? [area] : [];
    });
    const potential = areas.find((area) => area.state === 'potential');
    const observed = areas.find((area) => area.state === 'occurred' && area.review !== 'unreviewed');
    const unreviewed = areas.find((area) => area.state === 'occurred' && area.review === 'unreviewed');
    if (potential)
      legend.push({
        kind: 'potential-area',
        label: t('Vùng có nguy cơ sạt lở', 'Potential landslide extent'),
        area: landslideAreaStyle(potential)
      });
    if (observed)
      legend.push({
        kind: 'observed-area',
        label: t('Vết sạt lở đã rà soát', 'Reviewed landslide extent'),
        area: landslideAreaStyle(observed)
      });
    if (unreviewed)
      legend.push({
        kind: 'unreviewed-area',
        label: t('Vết sạt lở chưa rà soát', 'Unreviewed landslide extent'),
        area: landslideAreaStyle(unreviewed)
      });
  }
  if ((layers.roads || routeVisible) && layers.status)
    legend.push(
      { kind: 'blocked', label: t('Đường bị chặn', 'Blocked road') },
      { kind: 'risk', label: t('Nguy cơ sạt lở', 'Landslide risk on road') },
      { kind: 'uncertain', label: t('Đường cần xác minh', 'Road to verify') }
    );
  if (layers.roads && !affectedOnly)
    legend.push({
      kind: 'network',
      label: layers.status ? t(...roadStatusLabels.open) : t('Mạng đường', 'Road network')
    });
  if (routeVisible) legend.push({ kind: 'selected', label: t('Tuyến đang xem', 'Selected route') });
  if (layers.aoi) legend.push({ kind: 'aoi', label: t('Vùng đánh giá', 'Assessment area') });
  if (layers.communities)
    legend.push(
      { kind: 'community', symbol: 'community', label: t('Địa bàn dân cư', 'Community') },
      { kind: 'priority', symbol: 'community', label: t('Ưu tiên cứu hộ', 'Rescue priority') }
    );
  if (layers.staging) legend.push({ kind: 'staging', symbol: 'staging', label: t('Điểm tập kết', 'Staging point') });
  if (layers.hlz && hasHLZData)
    legend.push({ kind: 'hlz', symbol: 'hlz', label: t('Vị trí hạ cánh đề xuất', 'Proposed landing site') });
  if ((layers.crossings ?? layers.status) && hazards.some((h) => h.kind === 'bridge'))
    legend.push({ kind: 'bridge', symbol: 'bridge', label: t('Cầu cần xác minh', 'Bridge to verify') });
  if ((layers.crossings ?? layers.status) && hazards.some((h) => h.kind === 'crossing'))
    legend.push({ kind: 'crossing', symbol: 'crossing', label: t('Điểm vượt khe', 'Gully crossing') });
  if (layers.flood && hazards.some((h) => h.kind === 'flood'))
    legend.push({ kind: 'flood', symbol: 'flood', label: t('Điểm nghi ngập', 'Possible flood site') });
  if (gisObservations.some((kind) => kind !== 'survey' && kind !== 'help'))
    legend.push({
      kind: 'field-warning',
      fieldSymbol: true,
      label: t('Ghi nhận chưa xác minh', 'Unreviewed observations')
    });
  if (gisObservations.includes('survey'))
    legend.push({ kind: 'field-survey', fieldSymbol: true, label: t('Điểm khảo sát', 'Survey points') });
  if (layers.communities || layers.landslide || layers.status)
    legend.push({ kind: 'overlap', uiSymbol: 'layers', label: t('Nhiều điểm gộp', 'Grouped points') });
  const visibleLegend = legendExpanded
    ? legend
    : legend.filter(
        (item) =>
          item.kind.startsWith('households-') ||
          [
            'stranded-device',
            'field-help',
            'resident-device',
            'rescue-device',
            'network',
            'blocked',
            'risk',
            'uncertain',
            'selected',
            'potential-area',
            'observed-area',
            'unreviewed-area',
            'field-warning',
            'field-survey'
          ].includes(item.kind)
      );

  return (
    <>
      <div className="map-toolbar" ref={toolbar} role="group" aria-label={t('Công cụ bản đồ', 'Map tools')}>
        <button
          className="icon-button map-panel-toggle"
          aria-controls="response-panel"
          aria-expanded={!panelCollapsed}
          onClick={onTogglePanel}
          aria-label={
            panelCollapsed
              ? t('Mở bảng thông tin', 'Show information panel')
              : t('Ẩn bảng thông tin', 'Hide information panel')
          }
          title={
            panelCollapsed
              ? t('Mở bảng thông tin', 'Show information panel')
              : t('Ẩn bảng thông tin', 'Hide information panel')
          }
        >
          <UiIcon name={panelCollapsed ? 'panelOpen' : 'panelClose'} />
        </button>
        {headerCollapsed && (
          <button
            className="icon-button map-header-restore"
            onClick={onShowHeader}
            aria-label={t('Hiện tiêu đề', 'Show header')}
            title={t('Hiện tiêu đề', 'Show header')}
          >
            <UiIcon name="expand" />
          </button>
        )}
        {children}
        <div className="map-tool-group map-primary-actions">
          {journeyControl}
          <button
            className="icon-button map-layer-trigger map-layer-launcher"
            data-map-layers-trigger
            aria-label={t('Lớp bản đồ', 'Layers')}
            title={t('Lớp bản đồ', 'Layers')}
            aria-expanded={layersOpen}
            aria-controls="map-layers-panel"
            onClick={onOpenLayers}
          >
            <UiIcon name="layers" />
            <span>{t('Lớp', 'Layers')}</span>
          </button>
          <button
            className="icon-button map-tool-toggle"
            aria-label={t('Công cụ bổ sung', 'Additional map tools')}
            title={t('Công cụ bổ sung', 'Additional map tools')}
            aria-expanded={toolsExpanded}
            aria-controls="map-advanced-tools"
            onClick={() => setToolsExpanded((open) => !open)}
          >
            <UiIcon name="settings" />
            <span>{t('Công cụ', 'Tools')}</span>
          </button>
          {onToggleTimeline && (
            <button
              className="icon-button map-timeline-toggle"
              aria-label={t('Diễn biến sự kiện', 'Incident timeline')}
              title={t('Diễn biến sự kiện', 'Incident timeline')}
              aria-expanded={timelineExpanded}
              aria-controls="assessment-timeline"
              onClick={onToggleTimeline}
            >
              <UiIcon name="history" />
              <span>{t('Diễn biến', 'Timeline')}</span>
            </button>
          )}
        </div>
      </div>
      <div
        className="map-advanced-tools"
        id="map-advanced-tools"
        role="group"
        aria-label={t('Công cụ bổ sung', 'Additional map tools')}
        hidden={!toolsExpanded}
      >
        {flyoverControl}
        {/* Data opens layers and the GIS workspace; tools take map input until closed. */}
        <div className="map-tool-group" role="group" aria-label={t('Dữ liệu', 'Data')}>
          <button
            className="icon-button map-gis-trigger"
            aria-label={t('Dữ liệu GIS', 'GIS data')}
            title={t('Dữ liệu GIS', 'GIS data')}
            onClick={onOpenGis}
          >
            <UiIcon name="polygon" />
            <span>GIS</span>
          </button>
          {onCompareImagery && (
            <button
              className="icon-button map-compare-trigger"
              aria-label={t('So sánh ảnh trước và sau', 'Compare before and after imagery')}
              title={t('So sánh ảnh trước và sau', 'Compare before and after imagery')}
              onClick={onCompareImagery}
            >
              <UiIcon name="image" />
              <span>{t('Trước, sau', 'Before, after')}</span>
            </button>
          )}
        </div>
        <div className="map-tool-group" role="group" aria-label={t('Đo và vẽ', 'Measure and draw')}>
          <button
            className="icon-button map-measure-trigger"
            aria-label={t('Đo trên bản đồ 2D', 'Measure on 2D map')}
            title={t('Đo trên bản đồ 2D', 'Measure on 2D map')}
            aria-pressed={measuring}
            onClick={onMeasure}
          >
            <UiIcon name="ruler" />
            <span>{t('Đo', 'Measure')}</span>
          </button>
          <button
            className="icon-button map-draw-trigger"
            aria-label={t('Vẽ trên bản đồ 2D', 'Draw on 2D map')}
            title={t('Vẽ trên bản đồ 2D', 'Draw on 2D map')}
            aria-pressed={drawing}
            onClick={onDraw}
          >
            <UiIcon name="edit" />
            <span>{t('Vẽ', 'Draw')}</span>
          </button>
          <button
            className="icon-button map-location-trigger"
            aria-label={t('Thông tin vị trí', 'Location information')}
            title={t('Thông tin vị trí', 'Location information')}
            aria-pressed={locating}
            onClick={onLocation}
          >
            <UiIcon name="location" />
            <span>{t('Vị trí', 'Location')}</span>
          </button>
        </div>
      </div>
      <div className="map-tools" role="group" aria-label={t('Điều khiển bản đồ', 'Map controls')}>
        <div className="map-zoom">
          <button
            className="icon-button"
            onClick={onZoomIn}
            aria-label={t('Phóng to', 'Zoom in')}
            title={t('Phóng to', 'Zoom in')}
          >
            <UiIcon name="zoomIn" />
          </button>
          <button
            className="icon-button"
            onClick={onZoomOut}
            aria-label={t('Thu nhỏ', 'Zoom out')}
            title={t('Thu nhỏ', 'Zoom out')}
          >
            <UiIcon name="zoomOut" />
          </button>
        </div>
        <button
          className="icon-button"
          onClick={onResetView}
          aria-label={t('Xem toàn khu vực', 'Fit area')}
          title={t('Xem toàn khu vực', 'Fit area')}
        >
          <UiIcon name="fit" />
        </button>
        {mapMode === '3d' && onToggleOrbit && (
          <button
            className="icon-button map-orbit"
            aria-pressed={orbiting}
            onClick={onToggleOrbit}
            aria-label={t('Xoay địa hình', 'Orbit terrain')}
            title={t('Xoay địa hình; kéo bản đồ để dừng', 'Orbit terrain; drag the map to stop')}
          >
            <UiIcon name="redo" />
          </button>
        )}
        <div className="map-mode-group" role="group" aria-label={t('Góc nhìn bản đồ', 'Map view')}>
          {(['2d', '3d'] as const).map((mode) => (
            <button
              key={mode}
              className="icon-button map-mode"
              aria-pressed={mapMode === mode}
              onClick={() => onChangeMapMode(mode)}
              aria-label={t('Chuyển sang ', 'Switch to ') + mode.toUpperCase()}
              title={
                mode === '3d'
                  ? t('Ctrl + kéo để nghiêng và xoay', 'Ctrl + drag to tilt and rotate')
                  : t('Bản đồ 2D', '2D map')
              }
            >
              {mode.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={legendRef}
        className="map-bottom-bar"
        hidden={layersOpen || measuring || drawing || locating || !legend.length}
        data-expanded={legendExpanded}
        data-minimized={legendMinimized}
      >
        <div className="map-legend-heading">
          {legend.length > 0 && (
            <button
              className="text-button legend-toggle"
              aria-expanded={!legendMinimized && !compactLegend}
              aria-controls="map-legend-items"
              onClick={() => {
                if (legendMinimized || compactLegend) {
                  onActivateMapContext?.();
                  openMapSurface('legend');
                }
                setLegendMinimized(false);
                setLegendExpanded((expanded) => compactLegend || legendMinimized || !expanded);
              }}
            >
              {t('Chú giải', 'Legend')}
              <UiIcon name={!legendMinimized && legendExpanded ? 'collapse' : 'expand'} size={14} />
            </button>
          )}
          {!legendMinimized && (
            <button
              className="icon-button legend-minimize"
              aria-label={t('Thu gọn chú giải', 'Minimize legend')}
              title={t('Thu gọn chú giải', 'Minimize legend')}
              onClick={() => setLegendMinimized(true)}
            >
              <UiIcon name="minus" size={14} />
            </button>
          )}
        </div>
        {!layersOpen && !measuring && !drawing && !legendMinimized && visibleLegend.length > 0 && (
          <div className="map-legend" id="map-legend-items" aria-label={t('Chú giải', 'Legend')}>
            {visibleLegend.map(({ kind, label, symbol, uiSymbol, fieldSymbol, area }) => (
              <span className="legend-item" key={kind}>
                <span className="legend-sample">
                  {kind === 'stranded-device' ? (
                    <i className="tracked-device-symbol is-resident is-stranded" aria-hidden="true" />
                  ) : kind === 'resident-device' || kind === 'rescue-device' ? (
                    <DeviceLegendSymbol role={kind === 'resident-device' ? 'resident' : 'rescue'} />
                  ) : area ? (
                    <i className="legend-area" aria-hidden="true">
                      <svg viewBox="0 0 28 22">
                        <rect
                          x="2"
                          y="3"
                          width="24"
                          height="16"
                          rx="1"
                          fill={area.color}
                          fillOpacity={area.fillOpacity}
                          stroke={area.color}
                          strokeWidth={area.weight}
                          strokeDasharray={area.dashArray}
                        />
                      </svg>
                    </i>
                  ) : kind.startsWith('households-') ? (
                    <i className="legend-household" data-status={kind.slice(11)} aria-hidden="true">
                      <UiIcon name="people" size={16} />
                    </i>
                  ) : kind === 'blocked' || kind === 'risk' ? (
                    <RoadConditionSymbol condition={kind} />
                  ) : fieldSymbol ? (
                    <i
                      className={
                        'field-legend-symbol' +
                        (kind === 'field-survey' ? ' is-survey' : kind === 'field-help' ? ' is-help' : '')
                      }
                      aria-hidden="true"
                    >
                      {kind === 'field-survey' ? 'i' : '!'}
                    </i>
                  ) : symbol ? (
                    <MapPoiSample symbol={symbol} kind={kind} />
                  ) : uiSymbol ? (
                    <UiIcon name={uiSymbol} size={18} />
                  ) : (
                    <i
                      className={'line ' + kind}
                      style={{
                        borderColor:
                          kind === 'network'
                            ? layers.imagery
                              ? roadColors.networkImagery
                              : roadColors.networkTerrain
                            : swatchColors[kind]
                      }}
                      aria-hidden="true"
                    />
                  )}
                </span>
                {label}
              </span>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
