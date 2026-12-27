import type { Hazard } from '../../types/dear';

export function hazardLayerVisible(hazard: Pick<Hazard, 'kind'>, layers: Record<string, boolean>): boolean {
  return hazard.kind === 'landslide'
    ? Boolean(layers.landslide)
    : hazard.kind === 'flood'
      ? Boolean(layers.flood)
      : Boolean(layers.crossings ?? layers.status);
}
