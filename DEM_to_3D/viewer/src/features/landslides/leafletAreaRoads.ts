import { createPolyline, toLatLng, type LeafletLayerGroup } from '../../map-engine/leaflet';
import type { RoadSegment } from '../../types/dear';
import { roadGeographic } from '../../geo/projection';
import { roadAreaSection, type LandslideArea } from '../../domain/landslides/landslideAreas';
import { landslideAreaStyle } from './landslideAppearance';
/** A wide, translucent casing identifies only the linked interval; road status stays readable. */
export function addAreaRoadSections(
  group: LeafletLayerGroup,
  area: LandslideArea,
  roads: RoadSegment[],
  pane: string,
  crs?: string
): void {
  for (const link of area.roadLinks) {
    const road = roads.find((r) => r.id === link.roadId);
    if (!road) continue;
    const points = roadAreaSection(road, link).map((p) => {
      const v = roadGeographic(p, crs);
      return toLatLng(v.latitude, v.longitude);
    });
    if (points.length > 1)
      createPolyline(points, {
        pane,
        color: landslideAreaStyle(area).color,
        weight: 9,
        opacity: 0.3,
        dashArray: link.relation === 'threatens' ? '5 5' : undefined,
        interactive: false
      }).addTo(group);
  }
}
