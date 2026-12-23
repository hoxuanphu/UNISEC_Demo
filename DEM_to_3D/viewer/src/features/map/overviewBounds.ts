type Position = readonly [latitude: number, longitude: number];

/** An overview must contain the operational context AND the whole visible main-map frame.
 * Raster coverage describes the image, not the bounds of an operational task. */
export function overviewBounds(
  context: readonly Position[],
  visible: readonly Position[] = []
): [Position, Position] | null {
  let south = Infinity,
    north = -Infinity,
    west = Infinity,
    east = -Infinity;
  for (const positions of [context, visible])
    for (const [lat, lon] of positions) {
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85.05112878 || Math.abs(lon) > 180)
        continue;
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      west = Math.min(west, lon);
      east = Math.max(east, lon);
    }
  if (!Number.isFinite(south)) return null;
  return [
    [south - (north === south ? 0.001 : 0), west - (east === west ? 0.001 : 0)],
    [north + (north === south ? 0.001 : 0), east + (east === west ? 0.001 : 0)]
  ];
}
