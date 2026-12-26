import type { ProjectedPoint } from '../projection';
import type { TerrainMetadata } from '../../contracts/terrain';
import { projectedToPixel } from './coordinate';

export function gridValue(
  grid: Float32Array,
  metadata: TerrainMetadata,
  row: number,
  column: number
): number | undefined {
  const [rows, cols] = metadata.grid.shape;
  if (row < 0 || column < 0 || row >= rows || column >= cols) return undefined;
  const value = grid[row * cols + column];
  return Number.isFinite(value) ? value : undefined;
}

export function bilinearElevation(
  grid: Float32Array,
  metadata: TerrainMetadata,
  x: number,
  y: number
): { elevation?: number; row: number; column: number; interpolated: boolean } {
  const pixel = projectedToPixel(metadata, x, y);
  const column = Math.floor(pixel.column);
  const row = Math.floor(pixel.row);
  const fx = pixel.column - column;
  const fy = pixel.row - row;
  const values = [
    gridValue(grid, metadata, row, column),
    gridValue(grid, metadata, row, column + 1),
    gridValue(grid, metadata, row + 1, column),
    gridValue(grid, metadata, row + 1, column + 1)
  ];
  if (values.every((value) => value !== undefined)) {
    const [v00, v10, v01, v11] = values as number[];
    return {
      elevation: (1 - fy) * ((1 - fx) * v00 + fx * v10) + fy * ((1 - fx) * v01 + fx * v11),
      row,
      column,
      interpolated: true
    };
  }
  const nearest = gridValue(grid, metadata, Math.round(pixel.row), Math.round(pixel.column));
  return { elevation: nearest, row: Math.round(pixel.row), column: Math.round(pixel.column), interpolated: false };
}

export function nearestPixel(metadata: TerrainMetadata, x: number, y: number): { row: number; column: number } {
  const pixel = projectedToPixel(metadata, x, y);
  return { row: Math.round(pixel.row), column: Math.round(pixel.column) };
}

/**
 * Bilinear interpolation that preserves nodata holes. At the outermost pixel
 * row/column there is no four-cell neighborhood, so a finite pixel-center
 * lookup is used instead of inventing a value outside the grid.
 */
export function strictBilinearSample(
  grid: Float32Array,
  metadata: TerrainMetadata,
  point: ProjectedPoint
): { elevation?: number; pixel: { row: number; column: number } } {
  const pixel = projectedToPixel(metadata, point.x, point.y);
  const baseColumn = Math.floor(pixel.column);
  const baseRow = Math.floor(pixel.row);
  const [rows, columns] = metadata.grid.shape;
  if (pixel.column < -1e-9 || pixel.row < -1e-9 || pixel.column > columns - 1 + 1e-9 || pixel.row > rows - 1 + 1e-9) {
    return { pixel: { row: Math.round(pixel.row), column: Math.round(pixel.column) } };
  }
  if (baseColumn < 0 || baseRow < 0 || baseColumn >= columns || baseRow >= rows) {
    return { pixel: { row: Math.round(pixel.row), column: Math.round(pixel.column) } };
  }
  if (baseColumn === columns - 1 || baseRow === rows - 1) {
    return { elevation: gridValue(grid, metadata, baseRow, baseColumn), pixel: { row: baseRow, column: baseColumn } };
  }
  const fx = pixel.column - baseColumn;
  const fy = pixel.row - baseRow;
  const v00 = gridValue(grid, metadata, baseRow, baseColumn);
  const v10 = gridValue(grid, metadata, baseRow, baseColumn + 1);
  const v01 = gridValue(grid, metadata, baseRow + 1, baseColumn);
  const v11 = gridValue(grid, metadata, baseRow + 1, baseColumn + 1);
  const weights = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
  const values = [v00, v10, v01, v11];
  if (values.some((value, index) => value === undefined && weights[index] > 1e-12)) {
    return { pixel: { row: Math.round(pixel.row), column: Math.round(pixel.column) } };
  }
  return {
    elevation: values.reduce<number>((sum, value, index) => sum + (value ?? 0) * weights[index], 0),
    pixel: { row: baseRow, column: baseColumn }
  };
}
