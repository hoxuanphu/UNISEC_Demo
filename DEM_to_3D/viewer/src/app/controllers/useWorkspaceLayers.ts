import { useCallback, useEffect, useMemo, useState } from 'react';
import type { GeometryRecord } from '../../geo/vector/types';
import type { ScenarioManifest } from '../../data/scenarioManifest';
import type { Hazard } from '../../types/dear';
import { supportsBasemapTone } from '../../features/imagery/basemapTone';
import { type AnalysisSelection } from '../../features/imagery/analysisImagery';
import { useAnalysisImagery } from '../../features/imagery/useAnalysisImagery';
import { defaultLayerAppearance, type LayerAppearance } from '../../features/map/layerAppearance';
import { visibleMapRecords } from '../../features/map/visibleMapRecords';
import { defaultCoverageLayers, type CoverageLayers } from '../../features/presence/rescueCoverage';
import { useTerrainOverlays } from '../../features/terrain/useTerrainOverlays';

export const defaultWorkspaceLayers = {
  gis: true,
  aoi: false,
  imagery: true,
  context: true,
  hillshade: true,
  landslide: true,
  flood: true,
  roads: true,
  localRoads: true,
  devices: true,
  households: true,
  rescueCoverage: true,
  status: true,
  crossings: true,
  communities: true,
  staging: true,
  hlz: false,
  route: true
};

type Input = {
  offlineMode: boolean;
  localMap: boolean;
  datasetVersion: string;
  workspaceCrs?: string;
  manifest: ScenarioManifest | null;
  gisRecords: GeometryRecord[];
  hazards: Hazard[];
  historical: boolean;
  gisCardId: string | null;
};

/** Layer visibility, basemap/analysis imagery, terrain overlays and rescue coverage toggles. */
export function useWorkspaceLayers({
  offlineMode,
  localMap,
  datasetVersion,
  workspaceCrs,
  manifest,
  gisRecords,
  hazards,
  historical,
  gisCardId
}: Input) {
  const [layers, setLayers] = useState<Record<string, boolean>>(() => ({
    ...defaultWorkspaceLayers,
    context: !offlineMode || localMap
  }));
  const [layerAppearance, setLayerAppearance] = useState<LayerAppearance>(defaultLayerAppearance);
  const [layerSection, setLayerSection] = useState<'map' | 'rescue'>('map');
  const [coverageLayers, setCoverageLayers] = useState<CoverageLayers>(defaultCoverageLayers);
  const terrainOverlays = useTerrainOverlays();
  const analysisImagery = useAnalysisImagery(manifest?.analysisImagery, workspaceCrs);

  useEffect(() => {
    if (offlineMode) setLayers((previous) => ({ ...previous, context: localMap }));
  }, [offlineMode, localMap]);

  const imageryControls = useMemo(
    () => ({
      ...analysisImagery,
      setSelection: (selection: AnalysisSelection) => {
        terrainOverlays.suspendSar();
        analysisImagery.setSelection(selection);
      }
    }),
    [analysisImagery, terrainOverlays]
  );

  const analysisDisplay = useMemo(
    () => ({
      rasters: analysisImagery.rasters,
      opacity: analysisImagery.selection.opacity,
      balanceBasemap:
        analysisImagery.balanceBasemap &&
        supportsBasemapTone(analysisImagery.layers) &&
        analysisImagery.layers.some((layer) => layer.id === analysisImagery.selection.layer && layer.kind === 'optical')
    }),
    [
      analysisImagery.rasters,
      analysisImagery.selection.opacity,
      analysisImagery.balanceBasemap,
      analysisImagery.layers,
      analysisImagery.selection.layer
    ]
  );

  const displayedGis = useMemo(
    () => (historical ? [] : visibleMapRecords(gisRecords, layers, datasetVersion, hazards, gisCardId)),
    [gisRecords, layers, historical, datasetVersion, hazards, gisCardId]
  );

  const toggleLayer = useCallback((layerId: string) => {
    setLayers((previous) => ({ ...previous, [layerId]: !previous[layerId] }));
  }, []);

  const toggleCoverageLayer = useCallback((key: keyof CoverageLayers) => {
    setCoverageLayers((previous) => ({ ...previous, [key]: !previous[key] }));
  }, []);

  const resetLayers = useCallback(() => {
    setLayers({ ...defaultWorkspaceLayers, context: !offlineMode || localMap });
    analysisImagery.resetSelection();
    setCoverageLayers(defaultCoverageLayers);
    terrainOverlays.suspendSar();
    setLayerAppearance(defaultLayerAppearance);
  }, [offlineMode, localMap, analysisImagery, terrainOverlays]);

  return {
    layers,
    setLayers,
    layerAppearance,
    setLayerAppearance,
    layerSection,
    setLayerSection,
    coverageLayers,
    setCoverageLayers,
    toggleLayer,
    toggleCoverageLayer,
    terrainOverlays,
    analysisImagery,
    imageryControls,
    analysisDisplay,
    displayedGis,
    resetLayers
  };
}
