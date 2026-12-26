import * as THREE from 'three';
import { applyElevationColorRamp } from '../../terrain/colorRamp';
import type { GeographicPlacement } from '../../terrain/geographic';
import { buildBvh, disposeBvh, disposeObjectResources } from '../../terrain/raycast';
import type { LoadedModel } from '../../types/terrain';

export type ModelEntry = {
  model: LoadedModel;
  root: THREE.Object3D;
  group: THREE.Group;
  meshes: THREE.Mesh[];
};

export type SurfaceMaterial = THREE.MeshLambertMaterial;

export type OriginalSurfaceSnapshot = {
  map: THREE.Texture | null;
  color: THREE.Color;
  vertexColors: boolean;
};

export function configureRoot(root: THREE.Object3D, model: LoadedModel): void {
  if (root.userData.terrainViewerConfigured) return;
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    const material = mesh.material as THREE.MeshStandardMaterial;
    if (material?.isMeshStandardMaterial) {
      material.roughness = 0.92;
      material.metalness = 0;
    }
  });
  if (model.metadata) applyElevationColorRamp(root, model.metadata);
  root.userData.terrainViewerConfigured = true;
}

export function mountTerrainModels(
  scene: THREE.Scene,
  models: LoadedModel[],
  geographicPlacements?: GeographicPlacement[]
): ModelEntry[] {
  const entries = models.map((model, index) => {
    const root = model.gltf.scene;
    const group = new THREE.Group();
    group.name = `terrain-model-${model.id}`;
    const placement = geographicPlacements?.[index];
    if (placement) {
      group.position.set(placement.position.x, placement.position.y, placement.position.z);
      group.scale.set(1, placement.scaleY, 1);
    }
    configureRoot(root, model);
    group.add(root);
    scene.add(group);
    const meshes = buildBvh(root);
    model.bvhDisposed = false;
    return { model, root, group, meshes };
  });
  scene.updateMatrixWorld(true);
  return entries;
}

/**
 * Use the same neutral Lambert illumination for prepared imagery, online draping and context,
 * keeping snapshots of source and converted materials for lossless restoration on dispose.
 */
export function convertToLambertMaterials(
  entries: readonly ModelEntry[],
  preparedToneAssetId: string,
  maxAnisotropy: number
): {
  sourceMaterials: Map<THREE.Mesh, THREE.Material | THREE.Material[]>;
  originalMaterials: Map<SurfaceMaterial, OriginalSurfaceSnapshot>;
} {
  const sourceMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  entries.forEach((entry) =>
    entry.meshes.forEach((mesh) => {
      sourceMaterials.set(mesh, mesh.material);
      const convert = (source: THREE.Material): SurfaceMaterial => {
        const surface = source as THREE.MeshStandardMaterial;
        const material = new THREE.MeshLambertMaterial({
          map: surface.map ?? null,
          color: surface.color ?? '#ffffff',
          vertexColors: surface.vertexColors,
          side: source.side,
          transparent: source.transparent,
          opacity: source.opacity,
          alphaTest: source.alphaTest
        });
        material.userData.preparedBasemap = entry.model.metadata?.asset_id === preparedToneAssetId;
        return material;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(convert) : convert(mesh.material);
    })
  );

  const originalMaterials = new Map<SurfaceMaterial, OriginalSurfaceSnapshot>();
  entries.forEach((entry) =>
    entry.meshes.forEach((mesh) => {
      (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((material) => {
        const surface = material as SurfaceMaterial;
        if (surface.color && 'map' in surface && !originalMaterials.has(surface)) {
          if (surface.map && surface.map.anisotropy !== maxAnisotropy) {
            surface.map.anisotropy = maxAnisotropy;
            surface.map.needsUpdate = true;
          }
          originalMaterials.set(surface, {
            map: surface.map,
            color: surface.color.clone(),
            vertexColors: surface.vertexColors
          });
        }
      });
    })
  );

  return { sourceMaterials, originalMaterials };
}

export function disposeObjectGroup(group: THREE.Object3D | null): void {
  if (!group) return;
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  group.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (mesh.geometry && !disposedGeometries.has(mesh.geometry)) {
      disposedGeometries.add(mesh.geometry);
      mesh.geometry.dispose();
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    materials.forEach((material) => material?.dispose());
  });
}

export function disposeTerrainResources({
  entries,
  sourceMaterials,
  originalMaterials,
  scenarioOverlayGroup,
  scene
}: {
  entries: readonly ModelEntry[];
  sourceMaterials: Map<THREE.Mesh, THREE.Material | THREE.Material[]>;
  originalMaterials: Map<SurfaceMaterial, OriginalSurfaceSnapshot>;
  scenarioOverlayGroup?: THREE.Group | null;
  scene?: THREE.Scene;
}): void {
  if (scenarioOverlayGroup) {
    scene?.remove(scenarioOverlayGroup);
    disposeObjectGroup(scenarioOverlayGroup);
  }
  originalMaterials.forEach((original, material) => {
    material.map = original.map;
    material.color.copy(original.color);
    material.vertexColors = original.vertexColors;
    material.needsUpdate = true;
  });
  sourceMaterials.forEach((source, mesh) => {
    (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((material) => material.dispose());
    mesh.material = source;
  });
  entries.forEach((entry) => {
    // A reused model must release this renderer's GPU allocations and dispose
    // listeners too. Three.js can re-upload its retained geometry/texture data.
    disposeObjectResources(entry.root, false);
    if (entry.model.preserveResources) return;
    if (!entry.model.released && !entry.model.bvhDisposed) {
      disposeBvh(entry.root);
      entry.model.bvhDisposed = true;
    }
  });
}
