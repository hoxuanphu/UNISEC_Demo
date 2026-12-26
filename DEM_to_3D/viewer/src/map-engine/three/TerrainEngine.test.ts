import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { LoadedModel } from '../../types/terrain';
import { applyModeConstraints, computeInitialCameraPose } from './TerrainCamera';
import { createTerrainEngine } from './TerrainEngine';
import { isOcclusionVisible } from './TerrainPicking';
import { configureRoot, disposeObjectGroup, disposeTerrainResources, type ModelEntry } from './TerrainResources';

function createFakeLoadedModel(preserveResources: boolean): LoadedModel {
  const geometry = new THREE.BoxGeometry(10, 10, 10);
  const material = new THREE.MeshStandardMaterial({ color: '#ffffff' });
  const mesh = new THREE.Mesh(geometry, material);
  const scene = new THREE.Group();
  scene.add(mesh);
  return {
    id: preserveResources ? 'preserved' : 'disposable',
    name: 'Test DEM',
    gltf: { scene } as unknown as LoadedModel['gltf'],
    objectUrls: [],
    preserveResources,
    bvhDisposed: false,
    released: false
  };
}

describe('T12 map-engine/three', () => {
  it('configures meshes once and disposes/preserves BVH and restored materials cleanly', () => {
    const preservedModel = createFakeLoadedModel(true);
    const disposableModel = createFakeLoadedModel(false);
    const meshA = preservedModel.gltf.scene.children[0] as THREE.Mesh;
    const meshB = disposableModel.gltf.scene.children[0] as THREE.Mesh;
    const originalMatA = meshA.material as THREE.MeshStandardMaterial;
    const originalMatB = meshB.material as THREE.MeshStandardMaterial;

    configureRoot(preservedModel.gltf.scene, preservedModel);
    expect(meshA.castShadow).toBe(false);
    expect(meshA.receiveShadow).toBe(true);
    expect(originalMatA.roughness).toBe(0.92);
    expect(originalMatA.metalness).toBe(0);

    const lambertA = new THREE.MeshLambertMaterial({ color: '#cccccc' });
    const lambertB = new THREE.MeshLambertMaterial({ color: '#cccccc' });
    const lambertDisposeA = vi.spyOn(lambertA, 'dispose');
    const lambertDisposeB = vi.spyOn(lambertB, 'dispose');
    meshA.material = lambertA;
    meshB.material = lambertB;

    const entries: ModelEntry[] = [
      { model: preservedModel, root: preservedModel.gltf.scene, group: new THREE.Group(), meshes: [meshA] },
      { model: disposableModel, root: disposableModel.gltf.scene, group: new THREE.Group(), meshes: [meshB] }
    ];
    const sourceMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>([
      [meshA, originalMatA],
      [meshB, originalMatB]
    ]);
    const originalMaterials = new Map<
      THREE.MeshLambertMaterial,
      { map: THREE.Texture | null; color: THREE.Color; vertexColors: boolean }
    >([
      [lambertA, { map: null, color: new THREE.Color('#ffffff'), vertexColors: false }],
      [lambertB, { map: null, color: new THREE.Color('#ffffff'), vertexColors: false }]
    ]);

    const overlayGroup = new THREE.Group();
    const extraGeom = new THREE.BufferGeometry();
    const extraMat = new THREE.MeshBasicMaterial();
    const geomDispose = vi.spyOn(extraGeom, 'dispose');
    const matDispose = vi.spyOn(extraMat, 'dispose');
    overlayGroup.add(new THREE.Mesh(extraGeom, extraMat));

    disposeTerrainResources({
      entries,
      sourceMaterials,
      originalMaterials,
      scenarioOverlayGroup: overlayGroup
    });

    expect(geomDispose).toHaveBeenCalledTimes(1);
    expect(matDispose).toHaveBeenCalledTimes(1);
    expect(lambertDisposeA).toHaveBeenCalledTimes(1);
    expect(lambertDisposeB).toHaveBeenCalledTimes(1);
    expect(meshA.material).toBe(originalMatA);
    expect(meshB.material).toBe(originalMatB);
    expect(preservedModel.bvhDisposed).toBe(false);
    expect(disposableModel.bvhDisposed).toBe(true);
  });

  it('deduplicates shared geometries in disposeObjectGroup', () => {
    const sharedGeom = new THREE.BufferGeometry();
    const disposeSpy = vi.spyOn(sharedGeom, 'dispose');
    const group = new THREE.Group();
    group.add(new THREE.Mesh(sharedGeom, new THREE.MeshBasicMaterial()));
    group.add(new THREE.Mesh(sharedGeom, new THREE.MeshBasicMaterial()));
    disposeObjectGroup(group);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('computes 2D top-down vs 3D perspective camera poses and mode constraints', () => {
    const center = new THREE.Vector3(100, 50, -200);
    const size = new THREE.Vector3(1000, 200, 800);
    const pose2d = computeInitialCameraPose(center, size, 16 / 9, 45, '2d');
    const pose3d = computeInitialCameraPose(center, size, 16 / 9, 45, '3d');

    expect(pose2d.position.y).toBeGreaterThan(center.y);
    expect(Math.abs(pose2d.position.x - center.x)).toBeLessThan(1);
    expect(pose3d.position.x).toBeGreaterThan(center.x);
    expect(pose3d.position.z).toBeGreaterThan(center.z);
    expect(pose3d.far).toBeGreaterThan(pose3d.distance);

    const fakeControls = { minPolarAngle: 0, maxPolarAngle: 1, enableRotate: true };
    applyModeConstraints(fakeControls, '2d');
    expect(fakeControls.enableRotate).toBe(false);
    expect(fakeControls.maxPolarAngle).toBeLessThanOrEqual(0.05);

    applyModeConstraints(fakeControls, '3d');
    expect(fakeControls.enableRotate).toBe(true);
    expect(fakeControls.minPolarAngle).toBeGreaterThan(0);
  });

  it('enforces depth-tested picking occlusion against terrain meshes', () => {
    expect(isOcclusionVisible(100, undefined, 2)).toBe(true);
    expect(isOcclusionVisible(100, 120, 2)).toBe(true);
    expect(isOcclusionVisible(101.5, 100, 2)).toBe(true);
    expect(isOcclusionVisible(115, 100, 2)).toBe(false);
  });

  it('falls back cleanly to 2D via onUnavailable when WebGL renderer creation fails', () => {
    const onUnavailable = vi.fn();
    const host = {
      clientWidth: 800,
      clientHeight: 600,
      appendChild: vi.fn()
    } as unknown as HTMLDivElement;

    const handle = createTerrainEngine({
      host,
      models: [],
      getState: () => ({
        mapMode: '3d',
        theme: 'light',
        locale: 'vi',
        measureMode: false,
        fillOpacity: 0.22
      }),
      adapters: {
        createTrackingOverlay: vi.fn() as never,
        createHouseholdOverlay: vi.fn() as never,
        terrainLandslideAreas: vi.fn() as never,
        disposeTerrainAreas: vi.fn(),
        terrainAreaLabel: vi.fn(() => null),
        responseOverviewPoints: () => []
      },
      callbacks: {
        onUnavailable,
        onImageryState: vi.fn()
      },
      createRenderer: () => {
        throw new Error('WebGL context unavailable');
      }
    });

    expect(handle).toBeNull();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });
});
