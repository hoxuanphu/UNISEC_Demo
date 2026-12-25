import * as THREE from 'three';
import type { TerrainMetadata } from '../types/terrain';
import { strides, type GridInput, type TerrainTile } from './terrainLodGrid';

/** Limit projected sample spacing, in CSS pixels. Keep native detail up close. */
export function terrainLevel(cellPixels: number, moving: boolean) {
  const limit = moving ? 24 : 3;
  for (let i = strides.length - 1; i > 0; i--) if (cellPixels * strides[i] <= limit) return i;
  return 0;
}

export function createTileRenderer(mesh: THREE.Mesh, tiles: TerrainTile[], spacing: number) {
  const bounds = tiles.map((tile) =>
    new THREE.Box3(new THREE.Vector3().fromArray(tile.bounds), new THREE.Vector3().fromArray(tile.bounds, 3))
      .expandByScalar(spacing * 0.003)
      .applyMatrix4(mesh.matrixWorld)
  );
  const selected = new Int8Array(tiles.length).fill(-2);
  const index = new THREE.BufferAttribute(new Uint32Array(mesh.geometry.index!.count), 1);
  index.setUsage(THREE.DynamicDrawUsage);
  const views = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
  const frustum = new THREE.Frustum(),
    matrix = new THREE.Matrix4();
  let count = 0;
  function update(camera: THREE.PerspectiveCamera, height: number, moving: boolean) {
    const scale = (spacing * height * camera.projectionMatrix.elements[5]) / 2;
    frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    let changed = false;
    bounds.forEach((box, i) => {
      const level = frustum.intersectsBox(box)
        ? terrainLevel(scale / Math.max(camera.near, box.distanceToPoint(camera.position)), moving)
        : -1;
      if (selected[i] !== level) {
        selected[i] = level;
        changed = true;
      }
    });
    if (!changed) return;
    count = 0;
    tiles.forEach((tile, i) => {
      if (selected[i] < 0) return;
      const faces = tile.levels[selected[i]];
      index.array.set(faces, count);
      count += faces.length;
    });
    index.clearUpdateRanges();
    if (count) {
      index.addUpdateRange(0, count);
      index.needsUpdate = true;
    }
  }
  function view(original: THREE.BufferGeometry) {
    let result = views.get(original);
    if (!result) {
      result = new THREE.BufferGeometry().setIndex(index);
      for (const [name, attr] of Object.entries(original.attributes)) result.setAttribute(name, attr);
      result.boundingSphere = original.boundingSphere;
      views.set(original, result);
    }
    result.setDrawRange(0, count);
    return result;
  }
  return {
    update,
    view,
    dispose() {
      for (const geometry of views.values()) {
        for (const key of Object.keys(geometry.attributes)) geometry.deleteAttribute(key);
        geometry.dispose();
      }
      views.clear();
    }
  };
}

type Entry = { group: THREE.Group; meshes: THREE.Mesh[]; model: { metadata?: TerrainMetadata | null } };
export function createTerrainLod(entries: Entry[], invalidate: () => void) {
  const workers = new Set<Worker>();
  const ready = new Map<Entry, ReturnType<typeof createTileRenderer>>();
  for (const entry of entries) {
    const metadata = entry.model.metadata;
    if (!metadata || entry.meshes.length !== 1 || typeof Worker === 'undefined') continue;
    const mesh = entry.meshes[0],
      geometry = mesh.geometry;
    const position = geometry.getAttribute('position'),
      indices = geometry.index?.array;
    const { a, b, d, e } = metadata.grid_transform;
    if (
      b ||
      d ||
      geometry.groups.length ||
      !position ||
      position.count < 10000 ||
      !(position instanceof THREE.BufferAttribute) ||
      !(position.array instanceof Float32Array) ||
      position.itemSize !== 3 ||
      !(indices instanceof Uint32Array || indices instanceof Uint16Array)
    )
      continue;
    // Transfer only private copies. The source index and BVH remain valid for picking.
    const [rows, columns] = metadata.grid.shape;
    const input: GridInput = {
      rows,
      columns,
      dx: Math.abs(a),
      dz: Math.abs(e),
      positions: position.array.slice(),
      indices: indices.slice()
    };
    let worker: Worker;
    try {
      worker = new Worker(new URL('./terrainLod.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      continue;
    } // Restricted or offline browser: retain the original mesh.
    workers.add(worker);
    const finish = () => {
      workers.delete(worker);
      worker.terminate();
    };
    worker.onerror = finish;
    worker.onmessage = ({ data }: MessageEvent<TerrainTile[] | null>) => {
      if (!workers.has(worker)) return;
      finish();
      if (!data?.length) return;
      ready.set(entry, createTileRenderer(mesh, data, Math.max(input.dx, input.dz)));
      invalidate();
    };
    worker.postMessage(input, [input.positions.buffer, input.indices.buffer]);
  }
  return {
    render(camera: THREE.PerspectiveCamera, height: number, moving: boolean, draw: () => void) {
      const restore = new Map<THREE.Mesh, THREE.BufferGeometry>();
      camera.updateMatrixWorld();
      try {
        for (const [entry, lod] of ready) {
          const source = entry.meshes[0].geometry;
          // A SAR surface temporarily supplies its own attributes. Keep all layers
          // at full resolution when it is bound.
          if (source.hasAttribute('sarUv')) continue;
          lod.update(camera, height, moving);
          entry.group.traverseVisible((object) => {
            if (!(object instanceof THREE.Mesh)) return;
            const geometry = object.geometry;
            // An imagery patch can share vertex positions and still draw only a subset of faces.
            if (
              geometry.getAttribute('position') !== source.getAttribute('position') ||
              geometry.index !== source.index
            )
              return;
            restore.set(object, geometry);
            object.geometry = lod.view(geometry);
          });
        }
        draw();
      } finally {
        restore.forEach((geometry, mesh) => {
          mesh.geometry = geometry;
        });
      }
    },
    dispose() {
      workers.forEach((worker) => worker.terminate());
      workers.clear();
      ready.forEach((lod) => lod.dispose());
      ready.clear();
    }
  };
}
