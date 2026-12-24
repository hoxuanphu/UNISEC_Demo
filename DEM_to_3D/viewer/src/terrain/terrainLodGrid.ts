/** Render-only index buffers. Coordinates and attributes always refer to original DEM vertices. */
export type GridInput = {
  positions: Float32Array;
  indices: Uint32Array | Uint16Array;
  dx: number;
  dz: number;
  columns: number;
  rows: number;
};
export type TerrainTile = {
  bounds: [number, number, number, number, number, number];
  levels: Uint32Array[];
};
const tileSize = 32;
export const strides = [1, 2, 4, 8];

export function buildTerrainTiles(input: GridInput): TerrainTile[] | null {
  const { positions, indices, dx, dz, columns, rows } = input;
  const count = positions.length / 3;
  if (
    !(dx > 0 && dz > 0) ||
    !Number.isSafeInteger(columns * rows) ||
    columns < 2 ||
    rows < 2 ||
    columns * rows > 4_000_000 ||
    !count ||
    indices.length % 3
  )
    return null;
  let left = Infinity,
    top = Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    left = Math.min(left, positions[i]);
    top = Math.min(top, positions[i + 2]);
  }
  const vertices = new Int32Array(columns * rows).fill(-1);
  const address = new Int32Array(count);
  for (let i = 0; i < count; ++i) {
    const x = (positions[3 * i] - left) / dx,
      z = (positions[3 * i + 2] - top) / dz;
    const c = Math.round(x),
      r = Math.round(z),
      at = r * columns + c;
    if (
      c >= columns ||
      r >= rows ||
      vertices[at] !== -1 ||
      !Number.isFinite(positions[3 * i + 1]) ||
      !(Math.abs(c - x) < 0.002 && Math.abs(r - z) < 0.002)
    )
      return null;
    vertices[at] = i;
    address[i] = at;
  }

  // The BVH can reorder faces. Recover their cells without assuming a particular diagonal.
  const first = new Int32Array(vertices.length).fill(-1);
  const second = new Int32Array(vertices.length).fill(-1);
  const cornerMask = new Uint8Array(vertices.length);
  let winding = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = address[indices[i]],
      b = address[indices[i + 1]],
      c = address[indices[i + 2]];
    const x = a % columns,
      y = Math.floor(a / columns);
    const u = b % columns,
      v = Math.floor(b / columns);
    const p = c % columns,
      q = Math.floor(c / columns);
    const minX = Math.min(x, u, p),
      minY = Math.min(y, v, q);
    const sign = (u - x) * (q - y) - (p - x) * (v - y);
    if (
      Math.max(x, u, p) - minX !== 1 ||
      Math.max(y, v, q) - minY !== 1 ||
      Math.abs(sign) !== 1 ||
      (winding && winding !== sign)
    )
      return null;
    winding = sign;
    const cell = minY * columns + minX;
    const mask =
      (1 << (x - minX + 2 * (y - minY))) | (1 << (u - minX + 2 * (v - minY))) | (1 << (p - minX + 2 * (q - minY)));
    if (first[cell] === -1) {
      first[cell] = i;
      cornerMask[cell] = mask;
    } else {
      const diagonal = cornerMask[cell] & mask;
      if (second[cell] !== -1 || (diagonal !== 6 && diagonal !== 9)) return null;
      second[cell] = i;
    }
  }

  // Summed-area table: never collapse a block crossing a hole or partial cell.
  const sums = new Int32Array(vertices.length);
  for (let r = 1; r < rows; r++)
    for (let c = 1; c < columns; c++) {
      const i = r * columns + c;
      sums[i] = sums[i - 1] + sums[i - columns] - sums[i - columns - 1] + Number(second[i - columns - 1] >= 0);
    }
  function full(x: number, y: number, size: number) {
    if (x < 0 || y < 0 || x + size >= columns || y + size >= rows) return false;
    const i = y * columns + x,
      j = i + size * columns;
    return sums[j + size] - sums[j] - sums[i + size] + sums[i] === size * size;
  }
  const tiles: TerrainTile[] = [];
  for (let row = 0; row < rows - 1; row += tileSize)
    for (let col = 0; col < columns - 1; col += tileSize) {
      let low = Infinity,
        high = -Infinity;
      const levels: Uint32Array[] = [];
      for (const stride of strides) {
        const out: number[] = [];
        function face(a: number, b: number, c: number) {
          if (winding > 0) out.push(vertices[a], vertices[b], vertices[c]);
          else out.push(vertices[a], vertices[c], vertices[b]);
        }
        function visit(x: number, y: number, size: number) {
          if (x >= columns - 1 || y >= rows - 1) return;
          const i = y * columns + x;
          if (size === 1) {
            for (const f of [first[i], second[i]])
              if (f >= 0) {
                for (let k = f; k < f + 3; k++) {
                  const vertex = indices[k],
                    h = positions[3 * vertex + 1];
                  out.push(vertex);
                  if (stride === 1) {
                    low = Math.min(low, h);
                    high = Math.max(high, h);
                  }
                }
              }
            return;
          }
          const half = size / 2;
          if (size === stride && !full(x, y, size)) {
            // A partially covered stride block stays at native resolution.
            for (let r = y; r < y + size; ++r) for (let c = x; c < x + size; ++c) visit(c, r, 1);
            return;
          }
          if (size > stride) {
            visit(x, y, half);
            visit(x + half, y, half);
            visit(x, y + half, half);
            visit(x + half, y + half, half);
            return;
          }
          const b = i + size,
            d = i + size * columns,
            c = d + size;
          // Adjacent tiles can select different levels. Keep every original vertex
          // along shared borders and around incomplete blocks to avoid T-junctions.
          const north = y === row || !full(x, y - size, size);
          const east = x + size === col + tileSize || !full(x + size, y, size);
          const south = y + size === row + tileSize || !full(x, y + size, size);
          const west = x === col || !full(x - size, y, size);
          if (!(north || east || south || west)) {
            face(i, b, c);
            face(i, c, d);
            return;
          }
          const center = i + half * (columns + 1);
          function edge(start: number, step: number, dense: boolean) {
            if (!dense) face(center, start, start + size * step);
            else for (let j = 0; j < size; j++) face(center, start + j * step, start + (j + 1) * step);
          }
          edge(i, 1, north);
          edge(b, columns, east);
          edge(c, -1, south);
          edge(d, -columns, west);
        }
        visit(col, row, tileSize);
        if (!out.length) break;
        levels.push(new Uint32Array(out));
      }
      if (levels.length)
        tiles.push({
          bounds: [
            left + col * dx,
            low,
            top + row * dz,
            left + (col + tileSize) * dx,
            high,
            top + (row + tileSize) * dz
          ],
          levels
        });
    }
  return tiles;
}
