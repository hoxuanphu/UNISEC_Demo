import type { LoadedModel, LoadedTerrain, TerrainData } from '../types/terrain';

// Load Three.js and upload decoders only when an operator opens a 3D model.
let runtime: typeof import('./upload') | undefined;
async function modelRuntime() {
  return runtime ?? (runtime = await import('./upload'));
}

export async function loadModelFiles(files: File[], mode: 'single' | 'merge') {
  const tools = await modelRuntime();
  const selected = tools.selectUploadedFiles(files, mode);
  return {
    models: await tools.loadUploadedModels(selected),
    names: selected.filter((file) => !file.webkitRelativePath.includes('_tiles/')).map((file) => file.name)
  };
}

/** The surface comes from the grid the 2D map already holds; only the image may still be downloading. */
export async function buildTerrain3D(
  data: TerrainData,
  imageUrl?: string,
  signal?: AbortSignal
): Promise<LoadedTerrain> {
  const [{ createGridTerrain }] = await Promise.all([import('./gridTerrain'), modelRuntime()]);
  return { ...data, gltf: { scene: await createGridTerrain(data, imageUrl, signal) } };
}

export function releaseModels(models: readonly LoadedModel[]): void {
  // Every model enters through one of the async loaders above.
  if (models.length) runtime?.releaseUploadedModels(models);
}
