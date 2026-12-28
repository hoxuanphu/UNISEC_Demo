import type { MeshMetadata, TerrainData, TerrainMetadata } from '../types/terrain';
import { TerrainAssetError, validateGridBuffer, validateMetadata } from './validation';
import { readBinary, readResponse } from '../shared/http/readResponse';

export type TerrainAssetUrls = { metadata: string; grid: string };

/** Return true only when the URL's final path component exactly matches the contract filename. */
export function assetUrlMatchesFilename(url: string, filename: string): boolean {
  if (!filename || filename === '.' || filename === '..' || /[\\/]/.test(filename)) return false;
  try {
    const parsed = new URL(url, 'http://terrain.invalid/');
    const pathPart = parsed.pathname.split('/').filter(Boolean).at(-1);
    return pathPart !== undefined && decodeURIComponent(pathPart) === filename;
  } catch {
    return false;
  }
}

/** Validate that the renderable GLB geometry belongs to the metadata/grid pair. */
export function validateGltfMeshCounts(root: import('three').Object3D, meshMetadata: MeshMetadata): void {
  let vertexCount = 0;
  let triangleCount = 0;
  root.traverse((object) => {
    const mesh = object as import('three').Mesh;
    if (!mesh.isMesh) return;
    const position = mesh.geometry.getAttribute('position');
    if (!position) throw new TerrainAssetError('GLB mesh is missing a position attribute');
    vertexCount += position.count;
    const indexCount = mesh.geometry.getIndex()?.count;
    const meshTriangles = (indexCount ?? position.count) / 3;
    if (!Number.isInteger(meshTriangles))
      throw new TerrainAssetError('GLB mesh position/index count is not triangular');
    triangleCount += meshTriangles;
  });
  if (vertexCount !== meshMetadata.vertex_count) {
    throw new TerrainAssetError(`GLB vertex_count ${vertexCount} does not match metadata ${meshMetadata.vertex_count}`);
  }
  if (triangleCount !== meshMetadata.triangle_count) {
    throw new TerrainAssetError(
      `GLB triangle_count ${triangleCount} does not match metadata ${meshMetadata.triangle_count}`
    );
  }
}

/** The metadata places the map; it is small and validated before the grid is requested. */
export async function loadTerrainMetadata(
  urls: TerrainAssetUrls,
  signal?: AbortSignal,
  headers?: HeadersInit
): Promise<TerrainMetadata> {
  const response = headers
    ? await readResponse(urls.metadata, signal, undefined, headers)
    : await readResponse(urls.metadata, signal);
  const metadata = validateMetadata(await response.json());
  if (!assetUrlMatchesFilename(urls.grid, metadata.grid.file)) {
    throw new TerrainAssetError(`Grid URL does not match metadata grid.file (${metadata.grid.file})`);
  }
  return metadata;
}

export async function loadTerrainGrid(
  metadata: TerrainMetadata,
  url: string,
  signal?: AbortSignal,
  headers?: HeadersInit
): Promise<TerrainData> {
  const gridBuffer = await readBinary(url, headers ? { signal, headers } : { signal });
  validateGridBuffer(metadata, gridBuffer);
  // The contract is little-endian. Browser platforms are overwhelmingly
  // little-endian, but decode explicitly so a future big-endian target cannot
  // silently display corrupt elevations.
  const view = new DataView(gridBuffer);
  const grid = new Float32Array(metadata.grid.shape[0] * metadata.grid.shape[1]);
  for (let i = 0; i < grid.length; i += 1) grid[i] = view.getFloat32(i * 4, true);
  return { metadata, grid, gridBuffer };
}
