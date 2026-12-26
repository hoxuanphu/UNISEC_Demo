import type { TerrainMetadata, TerrainData } from '../contracts/terrain';
export * from '../contracts/terrain';
/** An uploaded glTF, or the surface built from a prepared elevation grid. */
export type TerrainScene = Pick<import('three/examples/jsm/loaders/GLTFLoader.js').GLTF, 'scene'>;

export type LoadedTerrain = TerrainData & {
  gltf: TerrainScene;
};

export type LoadedModel = {
  id: string;
  name: string;
  metadata?: TerrainMetadata;
  grid?: Float32Array;
  gridBuffer?: ArrayBuffer;
  gltf: TerrainScene;
  objectUrls: string[];
  released?: boolean;
  bvhDisposed?: boolean;
  preserveResources?: boolean;
  tilePyramid?: import('../terrain/tileMetadata').TilePyramidMetadata;
  tileFiles?: Map<string, File>;
};
