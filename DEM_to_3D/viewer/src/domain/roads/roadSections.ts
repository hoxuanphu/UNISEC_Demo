import type { RoadSegment } from '../../types/dear';

/** A journey cuts its first and last road where the traveller joins and leaves them. */
const cutMark = ':part:';
export const cutSectionId = (roadId: string, index: number) => `${roadId}${cutMark}${index}`;
export const isCutSection = (id: string) => id.includes(cutMark);
/** ID of the road a cut section was taken from; other IDs are returned unchanged. */
export const uncutRoadId = (id: string) => id.split(cutMark)[0];

/** Road IDs of `roads` that a journey over them uses, each once and in travel order.
 * `sourceRoadId` cannot answer this: on commune roads it names an upstream KMZ line. */
export function journeyRoadIds(roads: readonly RoadSegment[], sections: readonly RoadSegment[]): string[] {
  const known = new Set(roads.map((road) => road.id));
  return [
    ...new Set(
      sections.map((section) => {
        let id = section.id;
        while (!known.has(id) && isCutSection(id)) id = id.slice(0, id.lastIndexOf(cutMark));
        return known.has(id) ? id : section.id;
      })
    )
  ];
}
