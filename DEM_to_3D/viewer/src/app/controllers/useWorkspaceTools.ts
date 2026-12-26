import { useCallback, useRef, useState } from 'react';
import { useDrawSession } from '../../features/drawing';
import type { BasemapState } from '../../features/map/mapContracts';
import type { MapLocation } from '../../features/map/mapLocation';
import { useMeasurementSession } from '../../features/measurement';
import type { ContextMenuRequest } from '../../shared/ui/ContextMenu';
import type { FlyoverState } from '../../terrain/flyover/flyoverController';
import type { useWorkspaceInteraction } from '../useWorkspaceInteraction';

/**
 * Interactive tool sessions (measurement, drawing, location, profile, panels, map menu)
 * reusing `useWorkspaceInteraction` as the shared mode state machine.
 */
export function useWorkspaceTools(interaction: ReturnType<typeof useWorkspaceInteraction>) {
  const {
    showProfile,
    measurementOpen,
    drawOpen,
    locationOpen,
    activeDialog,
    mapMode,
    setMapMode,
    setActiveDialog,
    focusDistance,
    setFocusDistance,
    resetTools,
    recover2D: handle3DUnavailable,
    dispatch: dispatchInteraction
  } = interaction;

  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [headerCollapsed, setHeaderCollapsed] = useState(false);
  const [mobileView, setMobileView] = useState<'map' | 'info'>('map');
  const [basemapState, setBasemapState] = useState<BasemapState>({
    status: 'off',
    style: 'satellite',
    loaded: 0,
    total: 0
  });
  const [locationPoint, setLocationPoint] = useState<MapLocation | null>(null);
  const [orbiting, setOrbiting] = useState(false);
  const [mapQuery, setMapQuery] = useState('');
  const [flyoverState, setFlyoverState] = useState<FlyoverState>({ status: 'idle', time: 0, duration: 0 });
  const [mapMenu, setMapMenu] = useState<ContextMenuRequest | null>(null);
  const closeMapMenu = useCallback(() => setMapMenu(null), []);

  const { session: measureSession, dispatch: dispatchMeasureSession } = useMeasurementSession(mapMode, measurementOpen);
  const { session: drawSession, dispatch: dispatchDrawSession } = useDrawSession(mapMode, drawOpen);
  const profileReturnTarget = useRef<HTMLElement | null>(null);

  const focusMapTool = useCallback((selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    (button?.getClientRects().length ? button : document.querySelector<HTMLButtonElement>('.map-tool-toggle'))?.focus();
  }, []);

  const closeLocation = useCallback(() => {
    dispatchInteraction({ type: 'close-tool', tool: 'location' });
    focusMapTool('.map-location-trigger');
  }, [dispatchInteraction, focusMapTool]);

  const closeProfile = useCallback(() => {
    dispatchInteraction({ type: 'close-tool', tool: 'profile' });
    requestAnimationFrame(() => {
      const previous = profileReturnTarget.current;
      if (previous?.isConnected && previous.getClientRects().length) previous.focus({ preventScroll: true });
      else document.querySelector<HTMLElement>('#response-details:not([hidden]) h1')?.focus({ preventScroll: true });
    });
  }, [dispatchInteraction]);

  const toggleProfile = useCallback(() => {
    if (showProfile) {
      closeProfile();
      return;
    }
    profileReturnTarget.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dispatchInteraction({ type: 'toggle-tool', tool: 'profile' });
    setMobileView('map');
  }, [showProfile, closeProfile, dispatchInteraction]);

  const resetTerrainTools = useCallback(() => {
    resetTools();
    setLocationPoint(null);
  }, [resetTools]);

  const revealPanel = useCallback(() => {
    setPanelCollapsed(false);
    setMobileView('info');
    resetTools();
  }, [resetTools]);

  const otherMapTool = measurementOpen || drawOpen || locationOpen;

  return {
    showProfile,
    measurementOpen,
    drawOpen,
    locationOpen,
    activeDialog,
    mapMode,
    setMapMode,
    setActiveDialog,
    focusDistance,
    setFocusDistance,
    resetTools,
    handle3DUnavailable,
    panelCollapsed,
    setPanelCollapsed,
    timelineExpanded,
    setTimelineExpanded,
    headerCollapsed,
    setHeaderCollapsed,
    mobileView,
    setMobileView,
    basemapState,
    setBasemapState,
    locationPoint,
    setLocationPoint,
    orbiting,
    setOrbiting,
    mapQuery,
    setMapQuery,
    flyoverState,
    setFlyoverState,
    mapMenu,
    setMapMenu,
    closeMapMenu,
    measureSession,
    dispatchMeasureSession,
    drawSession,
    dispatchDrawSession,
    focusMapTool,
    closeLocation,
    closeProfile,
    toggleProfile,
    resetTerrainTools,
    revealPanel,
    otherMapTool
  };
}
