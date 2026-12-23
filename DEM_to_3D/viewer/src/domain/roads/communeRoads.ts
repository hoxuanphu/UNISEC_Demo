/** Commune roads and the main corridor are separate datasets with no shared junctions. */
export const isCommuneRoad = (road: { id: string }): boolean => road.id.startsWith('local-');
