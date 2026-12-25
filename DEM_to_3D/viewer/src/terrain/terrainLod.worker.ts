import { buildTerrainTiles, type GridInput } from './terrainLodGrid';

self.onmessage = ({ data }: MessageEvent<GridInput>) => {
  const tiles = buildTerrainTiles(data);
  self.postMessage(tiles, { transfer: tiles?.flatMap((tile) => tile.levels.map((level) => level.buffer)) });
};
