import type { LoadedModel, TerrainMetadata } from '../types/terrain';
import type { TerrainTile } from '../contracts/terrain';
export type { TerrainTile } from '../contracts/terrain';
export * from '../geo/terrain/terrainSampling';
export type AnalysisTerrain = {
  /** Reference metadata (first analyzable model) used for scene placement of overlays. */
  metadata: TerrainMetadata;
  /** Grid of the reference tile (kept for single-tile compatibility). */
  grid: Float32Array;
  gridBuffer: ArrayBuffer;
  gltf?: LoadedModel['gltf'];
  /** All analyzable tiles sharing the reference CRS (single model = one entry). */
  tiles: TerrainTile[];
};

type AnalysisInput = Pick<LoadedModel, 'metadata' | 'grid' | 'gridBuffer'> & { gltf?: LoadedModel['gltf'] };

function isAnalyzable(model: AnalysisInput): boolean {
  return Boolean(model.metadata?.analysis_supported && model.grid && model.gridBuffer);
}

function sameCrs(reference: TerrainMetadata, candidate: TerrainMetadata): boolean {
  return (
    reference.crs.authority.toUpperCase() === candidate.crs.authority.toUpperCase() &&
    reference.crs.code === candidate.crs.code
  );
}

/**
 * Select the analysis terrain from uploaded models. When several analyzable
 * models share the reference CRS, a composite multi-tile terrain is returned so
 * profiles can cross tile boundaries; otherwise the first analyzable model wins
 * (previous behavior).
 */
export function selectAnalysisTerrain(models: readonly AnalysisInput[]): AnalysisTerrain | null {
  const reference = models.find(isAnalyzable);
  if (!reference?.metadata || !reference.grid || !reference.gridBuffer) return null;
  const referenceMetadata: TerrainMetadata = reference.metadata;

  const tiles: TerrainTile[] = [];
  models.forEach((model) => {
    if (!isAnalyzable(model) || !model.metadata || !model.grid) return;
    if (!sameCrs(referenceMetadata, model.metadata)) return;
    tiles.push({ metadata: model.metadata, grid: model.grid });
  });

  return {
    metadata: reference.metadata,
    grid: reference.grid,
    gridBuffer: reference.gridBuffer,
    gltf: reference.gltf,
    tiles
  };
}
