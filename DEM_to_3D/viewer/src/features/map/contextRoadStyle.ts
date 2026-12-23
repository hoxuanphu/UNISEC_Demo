import type { RoadSegment } from '../../types/dear';
import { cautionWidth, roadColors, roadStroke } from '../../terrain/roadStyle';
import { roadCondition } from '../../domain/roads/roadConditions';
import { defaultLayerAppearance } from './layerAppearance';

/** Pixel widths shared by map and terrain. Local roads stay subordinate to the
 * operational network; a close view reveals detail without adding road labels. */
export function contextRoadStyle(
  road: RoadSegment,
  zoom: number,
  imagery: boolean,
  status: boolean,
  selected = false,
  networkOpacity = defaultLayerAppearance.networkOpacity
) {
  const condition = roadCondition(road);
  const warning = status && condition !== 'open';
  const detail = Math.max(0, Math.min(1, (zoom - 12) / 3));
  const statusWidth = condition === 'blocked' ? roadStroke.blocked : cautionWidth(zoom);
  return {
    color: warning
      ? condition === 'blocked'
        ? roadColors.blocked
        : roadColors.uncertain
      : imagery
        ? roadColors.reference
        : roadColors.networkTerrain,
    casing: selected && !(warning && condition === 'blocked') ? roadColors.inspectedCasing : roadColors.referenceCasing,
    weight: warning ? statusWidth : selected ? 3.5 : 1.6 + detail * 1.2,
    opacity:
      selected || warning
        ? 1
        : Math.min(1, ((0.5 + detail * 0.25) * networkOpacity) / defaultLayerAppearance.networkOpacity),
    dashed: warning && condition !== 'blocked',
    // Keep the complete graph visible. At overview scale it is a fine context line.
    casingWidth: warning ? statusWidth + 1.2 : selected ? 5 : 2.8 + detail * 1.2
  };
}
