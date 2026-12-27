import { stopCamera } from '../map/stopCamera';
import { keepAreasLegible } from '../landslides/legibleAreas';
import { useLandslideAppearance } from '../landslides/useLandslideAppearance';
import { avoidAreaLabelCollisions } from '../landslides/leafletAreaLabel';
import { surveyPointSvg } from '../../terrain/poiFrame';
import { detailInset } from '../map/detailInset';
import { areaMapLabel } from '../landslides/areaMapLabel';
import { usePointRendering } from '../map/usePointRendering';
import type { PointRenderingMode } from '../map/pointRendering';
import { landslideAreaOf } from '../../domain/landslides/landslideAreas';
import { landslideAreaStyle, landslideBoundaryCasing } from '../landslides/landslideAppearance';
import { addAreaRoadSections } from '../landslides/leafletAreaRoads';
import type { RoadSegment } from '../../types/dear';
import { fieldAreaOwner } from './fieldAreas';
import { useEffect, useMemo, useRef } from 'react';
import {
  createCircleMarker,
  createDivIcon,
  createGeoJsonLayer,
  createLayerGroup,
  createMarker,
  isPathLayer,
  isPolygonLayer,
  stopMapEventPropagation,
  toLatLng,
  type LeafletGeoJSON,
  type LeafletMap,
  type LeafletPolygon
} from '../../map-engine/leaflet';
import type { GeometryRecord } from '../../geo/vector/types';
import type { Locale } from '../../types/dear';
import { observationOf } from './model';
import { observationColor } from './labels';
import { observationMarker } from './mapMarker';
import { mapPane } from '../map/mapLayerOrder';
import { roadColors } from '../../terrain/roadStyle';
import { savedRouteOf } from '../routes/savedRoutes';
import { attachPointClusters, type ClusterablePoint } from '../map/pointClusterLayer';
import './observations.css';
const emptyRoads: RoadSegment[] = [];
const sameRecord = (a: GeometryRecord, b: GeometryRecord) =>
  a === b ||
  (a.id === b.id && a.name === b.name && a.role === b.role && a.visible === b.visible && a.feature === b.feature);

/** WGS84 reference overlays keep their IDs. They never enter the incident hazard/road assessment. */
export function ResponseGisLayer({
  mapRef,
  records,
  selectedId,
  request,
  enabled,
  interactive,
  locale = 'vi',
  groupIds = [],
  onSelect,
  onGroup,
  roads = emptyRoads,
  networkVersion,
  pointMode: modeOverride,
  compact = false,
  alwaysVisibleIds
}: {
  mapRef: React.MutableRefObject<LeafletMap | null>;
  records: GeometryRecord[];
  selectedId: string | null;
  request: { version: number; id: string | null };
  enabled: boolean;
  interactive: boolean;
  locale?: Locale;
  /** Members of the point group open in the side panel. */
  groupIds?: string[];
  onSelect: (id: string) => void;
  onGroup?: (ids: string[]) => void;
  roads?: RoadSegment[];
  networkVersion?: string;
  pointMode?: PointRenderingMode;
  compact?: boolean;
  /** Areas a road sign points at stay drawn at every zoom. */
  alwaysVisibleIds?: string[];
}): null {
  const { mode: preferenceMode } = usePointRendering();
  const pointMode = modeOverride ?? preferenceMode;
  const { fillOpacity } = useLandslideAppearance();
  const action = useRef(onSelect);
  action.current = onSelect;
  const openGroup = useRef(onGroup);
  openGroup.current = onGroup;
  const groupKey = groupIds.join('|');
  const prevPointsRef = useRef<Array<{ record: GeometryRecord; ownerId?: string }>>([]);
  const pointRecords = useMemo(() => {
    const next: Array<{ record: GeometryRecord; ownerId?: string }> = [];
    for (const record of records) {
      if (!record.visible || record.feature.geometry.type !== 'Point') continue;
      next.push({ record, ownerId: fieldAreaOwner(record, records)?.id });
    }
    const prev = prevPointsRef.current;
    if (
      prev.length === next.length &&
      prev.every(
        (entry, index) => sameRecord(entry.record, next[index].record) && entry.ownerId === next[index].ownerId
      )
    ) {
      return prev;
    }
    prevPointsRef.current = next;
    return next;
  }, [records]);
  const prevShapesRef = useRef<GeometryRecord[]>([]);
  const shapeRecords = useMemo(() => {
    const next = records.filter((r) => r.visible && r.feature.geometry.type !== 'Point');
    const prev = prevShapesRef.current;
    if (prev.length === next.length && prev.every((record, index) => sameRecord(record, next[index]))) {
      return prev;
    }
    prevShapesRef.current = next;
    return next;
  }, [records]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !enabled) return;
    const group = createLayerGroup().addTo(map);
    const disposeLabels = avoidAreaLabelCollisions(map);
    const minorAreas: LeafletPolygon[] = [];
    const collectMinor = (layer: LeafletGeoJSON, keep: boolean) => {
      if (!keep)
        layer.eachLayer((item) => {
          if (isPolygonLayer(item)) minorAreas.push(item);
        });
    };
    for (const record of shapeRecords) {
      const owner = fieldAreaOwner(record, shapeRecords);
      const mappedArea = landslideAreaOf(record);
      const observation = observationOf(record),
        selected = record.id === selectedId || owner?.id === selectedId;
      const pinned = !!alwaysVisibleIds?.includes(record.id);
      const referenceRoad = record.feature.properties.referenceKind === 'road-corridor';
      const savedRoute = savedRouteOf(record);
      const savedTerrain = savedRoute?.mode === 'foot' || (savedRoute !== null && (savedRoute.roadLengthM ?? 1) === 0);
      const color = savedRoute
        ? savedTerrain
          ? '#16a34a'
          : roadColors.selected
        : referenceRoad
          ? roadColors.reference
          : mappedArea
            ? landslideAreaStyle(mappedArea).color
            : observation
              ? observationColor(observation.kind)
              : record.role === 'aoi'
                ? '#219a7d'
                : record.role === 'footprint'
                  ? '#3186bc'
                  : '#b87919';
      const render = () => {
        const layer = createGeoJsonLayer(record.feature, {
          pane: mapPane(mappedArea ? 'landslides' : 'reference'),
          interactive,
          style: () =>
            mappedArea
              ? {
                  ...landslideAreaStyle(mappedArea, selected, fillOpacity, compact),
                  className: 'landslide-area is-' + mappedArea.state
                }
              : {
                  color,
                  weight: savedRoute ? (selected ? 4 : 3) : referenceRoad ? (selected ? 3 : 2) : selected ? 3 : 1.5,
                  fillOpacity: owner ? 0.18 : 0.03,
                  dashArray: record.role === 'footprint' ? '7 4' : undefined
                }
        });
        const label = mappedArea ? areaMapLabel(record, locale) : document.createElement('span');
        if (!mappedArea) label.textContent = record.name;
        // A drawn note is read on the map, so its text stays visible like a map label.
        const note = record.feature.properties.shape === 'note';
        layer.bindTooltip(label, {
          direction: 'top',
          permanent: note,
          className: note ? 'field-map-tooltip map-note-label' : 'field-map-tooltip'
        });
        if (interactive)
          layer.on('click', (event) => {
            stopMapEventPropagation(event.originalEvent);
            action.current(mappedArea ? record.id : (owner?.id ?? record.id));
          });
        return layer;
      };
      if (savedRoute)
        createGeoJsonLayer(record.feature, {
          pane: mapPane('reference'),
          interactive: false,
          style: {
            color: savedTerrain ? roadColors.footRim : roadColors.selectedCasing,
            weight: selected ? 7 : 6,
            opacity: 0.9,
            lineCap: 'round',
            lineJoin: 'round'
          }
        }).addTo(group);
      if (referenceRoad)
        createGeoJsonLayer(record.feature, {
          pane: mapPane('reference'),
          interactive: false,
          style: {
            color: roadColors.referenceCasing,
            weight: selected ? 5 : 4,
            opacity: 0.9,
            lineCap: 'round',
            lineJoin: 'round'
          }
        }).addTo(group);
      if (mappedArea)
        collectMinor(
          createGeoJsonLayer(record.feature, {
            pane: mapPane('landslides'),
            interactive: false,
            style: {
              color: landslideBoundaryCasing,
              weight: landslideAreaStyle(mappedArea, selected, fillOpacity, compact).weight + 1.2,
              opacity: 0.8,
              fill: false,
              lineCap: 'round',
              lineJoin: 'round'
            }
          }).addTo(group),
          selected || pinned
        );
      const displayed = render().addTo(group);
      if (mappedArea) collectMinor(displayed, selected || pinned);
      if (mappedArea)
        displayed.eachLayer((item) => {
          if (isPathLayer(item)) item.getElement()?.setAttribute('data-landslide-area', record.id);
        });
    }
    const disposeLegibility = keepAreasLegible(map, minorAreas);
    return () => {
      disposeLabels();
      disposeLegibility();
      group.remove();
    };
  }, [mapRef, shapeRecords, selectedId, enabled, interactive, locale, fillOpacity, compact, alwaysVisibleIds]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !enabled || !selectedId) return;
    const record = records.find((r) => r.visible && r.id === selectedId);
    const mappedArea = record && landslideAreaOf(record);
    if (!mappedArea || mappedArea.networkVersion !== networkVersion) return;
    const group = createLayerGroup().addTo(map);
    addAreaRoadSections(group, mappedArea, roads, mapPane('boundary'));
    return () => {
      group.remove();
    };
  }, [mapRef, records, selectedId, enabled, roads, networkVersion]);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !enabled) return;
    const group = createLayerGroup().addTo(map);
    const clustered: ClusterablePoint[] = [];
    for (const { record, ownerId } of pointRecords) {
      if (record.feature.geometry.type !== 'Point') continue;
      const observation = observationOf(record),
        selected = record.id === selectedId || ownerId === selectedId;
      const color = observation
        ? observationColor(observation.kind)
        : record.role === 'aoi'
          ? '#219a7d'
          : record.role === 'footprint'
            ? '#3186bc'
            : '#b87919';
      const render = () => {
        const layer = createGeoJsonLayer(record.feature, {
          pane: mapPane('reference'),
          interactive,
          // Leaflet applies style after pointToLayer; a static style would repaint point markers.
          style: () => ({}),
          pointToLayer: (_, position) => {
            if (!observation && (selected || record.feature.properties.sourceDatasetId)) {
              return createMarker(position, {
                pane: mapPane('selection'),
                interactive,
                keyboard: interactive,
                zIndexOffset: selected ? 1000 : 0,
                icon: createDivIcon({
                  html: surveyPointSvg(selected),
                  className: 'survey-reference-point ' + (selected ? 'map-selected-reference' : 'map-reference-point'),
                  iconSize: [28, 28],
                  iconAnchor: [14, 14],
                  tooltipAnchor: [0, -28]
                })
              });
            }
            if (!observation)
              return createCircleMarker(position, {
                pane: mapPane('selection'),
                radius: selected ? 6 : 4,
                className: selected ? 'map-selected-reference' : 'map-reference-point',
                color,
                weight: selected ? 2 : 1.5,
                fillColor: '#fafbf8',
                fillOpacity: 1,
                interactive
              });
            return observationMarker(position, record, observation, {
              pane: mapPane('selection'),
              selected,
              interactive
            });
          }
        });
        const label = document.createElement('span');
        label.textContent = record.name;
        const note = record.feature.properties.shape === 'note';
        layer.bindTooltip(label, {
          direction: 'top',
          permanent: note,
          className: note ? 'field-map-tooltip map-note-label' : 'field-map-tooltip'
        });
        if (interactive)
          layer.on('click', (event) => {
            stopMapEventPropagation(event.originalEvent);
            action.current(ownerId ?? record.id);
          });
        return layer;
      };
      const [lng, lat] = record.feature.geometry.coordinates;
      clustered.push({
        id: ownerId ?? record.id,
        name: record.name,
        latlng: toLatLng(lat, lng),
        color,
        selected,
        active: groupIds.includes(record.id),
        render
      });
    }
    const disposeClusters = attachPointClusters(map, group, clustered, {
      pane: mapPane('selection'),
      interactive,
      locale,
      tooltipClass: 'field-map-tooltip',
      mode: pointMode,
      // Without a group panel, fall back to opening the first member.
      onOpenGroup: (ids) => (openGroup.current ? openGroup.current(ids) : action.current(ids[0]))
    });
    return () => {
      disposeClusters();
      group.remove();
    };
    // groupKey stands in for groupIds so a new array with the same members does not redraw.
  }, [mapRef, pointRecords, selectedId, enabled, interactive, locale, groupKey, pointMode]);
  useEffect(() => {
    if (pointMode === 'individual' && groupKey) openGroup.current?.([]);
  }, [pointMode, groupKey]);
  const last = useRef(0);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !enabled || request.version === last.current) return;
    last.current = request.version;
    // Only an explicit cross-screen request changes the response map view.
    if (!request.id) return;
    const record = records.find((r) => r.id === request.id && r.visible);
    if (!record) return;
    const bounds = createGeoJsonLayer(record.feature).getBounds();
    if (bounds.isValid()) {
      const reserve = detailInset(map.getContainer()).right;
      stopCamera(map);
      map.fitBounds(bounds, {
        paddingTopLeft: [40, 40],
        paddingBottomRight: [40 + reserve, 40],
        maxZoom: 16,
        animate: false
      });
    }
  }, [mapRef, request, records, enabled]);
  return null;
}
