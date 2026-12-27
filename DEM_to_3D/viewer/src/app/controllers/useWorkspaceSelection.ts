import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction
} from 'react';
import type { GeometryRecord } from '../../geo/vector/types';
import { geometryPositions } from '../../geo/vector/types';
import { roadProjected } from '../../geo/projection';
import { landslideAreaOf } from '../../domain/landslides/landslideAreas';
import { selectAccessRoute } from '../../domain/response/routeReview';
import type { ScenarioTarget } from '../../features/geodata/scenarioOverlay';
import type { ViewControls } from '../../features/map/mapContracts';
import { detailInset } from '../../features/map/detailInset';
import { representedHazard } from '../../features/map/sourceRepresentation';
import type { Community, Hazard, ResponseSite, ScenarioRoutePair } from '../../types/dear';
import { mapCaseId, mapCaseReducer, noMapCase } from '../mapCase';

/** Resolve which map visibility layer should be enabled when inspecting an object by ID. */
export function layerForObjectId(
  id: string,
  hazards: readonly Hazard[],
  responseSites: readonly ResponseSite[]
): string | undefined {
  if (id.startsWith('device:') || id.startsWith('team:')) return 'devices';
  if (id.startsWith('hazard:')) {
    const hazard = hazards.find((item) => `hazard:${item.id}` === id);
    if (!hazard) return undefined;
    return hazard.kind === 'landslide' ? 'landslide' : hazard.kind === 'flood' ? 'flood' : 'crossings';
  }
  if (id.startsWith('road:')) return 'roads';
  if (id.startsWith('aoi:')) return 'aoi';
  return responseSites.find((item) => `poi:${item.id}` === id)?.kind;
}

type Input = {
  gisRecords: GeometryRecord[];
  crs?: string;
  communities: Community[];
  routes: Map<string, ScenarioRoutePair>;
  hazards: Hazard[];
  responseSites: ResponseSite[];
  selectedCommunityId: string | null;
  selectedRouteType: 'candidate' | 'direct';
  selectedObjectId: string | null;
  viewControlRef: MutableRefObject<ViewControls | null>;
  setMapMode: (mode: '2d' | '3d') => void;
  setMobileView: Dispatch<SetStateAction<'map' | 'info'>>;
  resetTools: () => void;
};

/** Map selection, active GIS/local map-case card state, camera focus helpers and detail focus return. */
export function useWorkspaceSelection({
  gisRecords,
  crs,
  communities,
  routes,
  hazards,
  responseSites,
  selectedCommunityId,
  selectedRouteType,
  selectedObjectId,
  viewControlRef,
  setMapMode,
  setMobileView,
  resetTools
}: Input) {
  const [cameraIntent, setCameraIntent] = useState<{ kind: 'selection' | 'route'; version: number }>({
    kind: 'selection',
    version: 0
  });
  const [gisScenarioRequest, setGisScenarioRequest] = useState<ScenarioTarget | null>(null);
  const [mapCase, dispatchMapCase] = useReducer(mapCaseReducer, noMapCase, (initial) => {
    const id = new URLSearchParams(location.search).get('gisPoint');
    return id ? mapCaseReducer(initial, { type: 'show', kind: 'gis', id }) : initial;
  });
  const gisCardId = mapCaseId(mapCase, 'gis');
  const localAreaId = mapCaseId(mapCase, 'area');
  const localRoadId = mapCaseId(mapCase, 'road');
  const householdId = mapCaseId(mapCase, 'household');
  const gisGroupIds = mapCase.group;
  const closeMapCase = useCallback(() => dispatchMapCase({ type: 'close' }), []);

  const [gisResponseView, setGisResponseView] = useState({
    version: 0,
    id: null as string | null
  });
  const gisCard = gisRecords.find((record) => record.id === gisCardId && record.visible);
  const gisGroup = gisRecords.filter((record) => record.visible && gisGroupIds.includes(record.id));

  const keepDisplayedGis = useCallback((displayedGis: GeometryRecord[]) => {
    dispatchMapCase({ type: 'keep-gis', ids: new Set(displayedGis.map((record) => record.id)) });
  }, []);

  const pendingFocusRef = useRef<Array<{ x: number; y: number }> | null>(null);
  const focusFrameRef = useRef(0);
  const detailReturnTarget = useRef<HTMLElement | null>(null);
  const [viewReadyVersion, setViewReadyVersion] = useState(0);
  const onViewReady = useCallback(() => setViewReadyVersion((version) => version + 1), []);

  const clearPendingFocus = useCallback(() => {
    cancelAnimationFrame(focusFrameRef.current);
    focusFrameRef.current = 0;
    pendingFocusRef.current = null;
  }, []);

  const focusMapOn = useCallback(
    (points: Array<{ x: number; y: number }>) => {
      cancelAnimationFrame(focusFrameRef.current);
      pendingFocusRef.current = points;
      focusFrameRef.current = requestAnimationFrame(() => {
        focusFrameRef.current = 0;
        if (!viewControlRef.current?.frameProjected) return;
        const pending = pendingFocusRef.current;
        if (!pending) return;
        pendingFocusRef.current = null;
        const area = document.querySelector<HTMLElement>('.map-area');
        viewControlRef.current.frameProjected(
          pending,
          matchMedia('(max-width: 600px)').matches ? { bottom: 400 } : area ? detailInset(area) : undefined
        );
      });
    },
    [viewControlRef]
  );

  useEffect(() => {
    if (!pendingFocusRef.current || !viewControlRef.current?.frameProjected) return;
    cancelAnimationFrame(focusFrameRef.current);
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = 0;
      const pending = pendingFocusRef.current;
      if (!pending || !viewControlRef.current?.frameProjected) return;
      pendingFocusRef.current = null;
      const area = document.querySelector<HTMLElement>('.map-area');
      viewControlRef.current.frameProjected(
        pending,
        matchMedia('(max-width: 600px)').matches ? { bottom: 400 } : area ? detailInset(area) : undefined
      );
    });
    return () => {
      cancelAnimationFrame(focusFrameRef.current);
      focusFrameRef.current = 0;
    };
  }, [viewReadyVersion, viewControlRef]);

  const selectedDeviceId = selectedObjectId?.startsWith('device:')
    ? selectedObjectId.slice(7)
    : selectedObjectId?.startsWith('team:')
      ? selectedObjectId.slice(5)
      : null;

  const selectedCommunity = useMemo(
    () => (selectedCommunityId ? communities.find((c) => c.id === selectedCommunityId) || null : null),
    [selectedCommunityId, communities]
  );

  const selectedRoutePair = useMemo(
    () => (selectedCommunityId ? routes.get(selectedCommunityId) || null : null),
    [routes, selectedCommunityId]
  );

  const activeRoute = useMemo(
    () => selectAccessRoute(selectedRoutePair, selectedRouteType),
    [selectedRoutePair, selectedRouteType]
  );

  const selectedSourceHazard = gisCard ? representedHazard(gisCard, hazards)?.id : undefined;
  const mapHazards = useMemo(
    () =>
      hazards
        .filter((hazard) => hazard.id !== selectedSourceHazard)
        .map((hazard) => ({ ...hazard, labelMode: hazard.labelMode ?? ('show' as const) })),
    [hazards, selectedSourceHazard]
  );

  const showMappedAreas = useCallback(
    (resetNav: () => void, enableLandslideLayer: () => void) => {
      const points = gisRecords
        .filter((record) => record.visible && landslideAreaOf(record))
        .flatMap((record) => geometryPositions(record.feature.geometry))
        .map(([lon, lat]) => roadProjected(lat, lon, crs));
      if (!points.length) return;
      clearPendingFocus();
      resetTools();
      resetNav();
      closeMapCase();
      setMobileView('map');
      setMapMode('2d');
      enableLandslideLayer();
      requestAnimationFrame(() => viewControlRef.current?.frameProjected?.(points));
    },
    [gisRecords, crs, clearPendingFocus, resetTools, closeMapCase, setMobileView, setMapMode, viewControlRef]
  );

  const returnDetailFocus = useCallback(() => {
    requestAnimationFrame(() => {
      const detail = document.querySelector<HTMLElement>('#response-details:not([hidden]) h1');
      if (detail) {
        detail.focus({ preventScroll: true });
        return;
      }
      const previous = detailReturnTarget.current;
      if (previous?.isConnected && previous.getClientRects().length) previous.focus({ preventScroll: true });
      else
        document
          .querySelector<HTMLElement>('#response-panel button, .workspace-nav button[aria-current="page"]')
          ?.focus({ preventScroll: true });
    });
  }, []);

  const resolveLayer = useCallback(
    (id: string) => layerForObjectId(id, hazards, responseSites),
    [hazards, responseSites]
  );

  return {
    cameraIntent,
    setCameraIntent,
    gisScenarioRequest,
    setGisScenarioRequest,
    mapCase,
    dispatchMapCase,
    gisCardId,
    localAreaId,
    localRoadId,
    householdId,
    gisGroupIds,
    closeMapCase,
    gisResponseView,
    setGisResponseView,
    gisCard,
    gisGroup,
    pendingFocusRef,
    focusFrameRef,
    detailReturnTarget,
    viewReadyVersion,
    onViewReady,
    clearPendingFocus,
    focusMapOn,
    selectedDeviceId,
    selectedCommunity,
    selectedRoutePair,
    activeRoute,
    mapHazards,
    showMappedAreas,
    returnDetailFocus,
    resolveLayer,
    keepDisplayedGis
  };
}
