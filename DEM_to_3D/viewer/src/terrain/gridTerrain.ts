import * as THREE from 'three';
import type { TerrainData, TerrainMetadata } from '../types/terrain';
import { pixelToProjected, projectedToScene } from './coordinate';
import { TerrainAssetError } from './validation';

/** Load a north-up texture that covers the grid from its first to its last pixel centre. */
async function loadGridTexture(url: string, signal?: AbortSignal): Promise<THREE.Texture> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new TerrainAssetError(`Terrain image request failed (${response.status}): ${url}`);
  const bitmap = await createImageBitmap(await response.blob(), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none'
  });
  const texture = new THREE.Texture(bitmap);
  texture.flipY = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Build the terrain surface from its elevation grid, in the layout dem_to_3d.py exports:
 * pixel-centre vertices, two triangles per cell, and no triangle where a corner has no data.
 */
export function createGridGeometry(metadata: TerrainMetadata, grid: Float32Array): THREE.BufferGeometry {
  const [rows, cols] = metadata.grid.shape;
  const vertexOf = new Int32Array(rows * cols).fill(-1);
  let cells = 0;
  const hasCell = (index: number) =>
    Number.isFinite(grid[index]) &&
    Number.isFinite(grid[index + 1]) &&
    Number.isFinite(grid[index + cols]) &&
    Number.isFinite(grid[index + cols + 1]);
  for (let row = 0; row < rows - 1; row += 1)
    for (let col = 0; col < cols - 1; col += 1) {
      const index = row * cols + col;
      if (!hasCell(index)) continue;
      cells += 1;
      vertexOf[index] = vertexOf[index + 1] = vertexOf[index + cols] = vertexOf[index + cols + 1] = 0;
    }
  let vertices = 0;
  for (let index = 0; index < vertexOf.length; index += 1) if (vertexOf[index] === 0) vertexOf[index] = vertices++;

  const { mesh } = metadata;
  if (mesh && (vertices !== mesh.vertex_count || cells * 2 !== mesh.triangle_count))
    throw new TerrainAssetError(
      `Grid surface has ${vertices} vertices and ${cells * 2} triangles; metadata expects ${mesh.vertex_count} and ${mesh.triangle_count}`
    );

  const positions = new Float32Array(vertices * 3);
  const uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(cells * 6);
  let corner = 0;
  for (let row = 0; row < rows; row += 1)
    for (let col = 0; col < cols; col += 1) {
      const index = row * cols + col;
      const vertex = vertexOf[index];
      if (vertex < 0) continue;
      const scene = projectedToScene(metadata, pixelToProjected(metadata, col, row), grid[index]);
      positions[vertex * 3] = scene.x;
      positions[vertex * 3 + 1] = scene.y;
      positions[vertex * 3 + 2] = scene.z;
      uvs[vertex * 2] = col / Math.max(cols - 1, 1);
      uvs[vertex * 2 + 1] = row / Math.max(rows - 1, 1);
      if (row === rows - 1 || col === cols - 1 || !hasCell(index)) continue;
      const right = vertexOf[index + 1];
      const below = vertexOf[index + cols];
      indices.set([vertex, below, right, right, below, vertexOf[index + cols + 1]], corner);
      corner += 6;
    }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  return geometry;
}

/** Without an image the viewer colours the surface by elevation. */
export async function createGridTerrain(
  { metadata, grid }: TerrainData,
  imageUrl?: string,
  signal?: AbortSignal
): Promise<THREE.Group> {
  const texture = imageUrl ? await loadGridTexture(imageUrl, signal) : null;
  try {
    signal?.throwIfAborted();
    const material = new THREE.MeshStandardMaterial({ map: texture, color: new THREE.Color(0.4, 0.4, 0.4) });
    const scene = new THREE.Group();
    scene.add(new THREE.Mesh(createGridGeometry(metadata, grid), material));
    return scene;
  } catch (error) {
    texture?.dispose();
    throw error;
  }
}
