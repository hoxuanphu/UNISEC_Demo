import type { SarRaster } from '../../terrain/sarOverlay';

export type TerrainOverlayOptions = {
  contours: boolean;
  interval: number;
  sar: SarRaster | null;
  band: number;
  sarVisible: boolean;
  opacity: number;
};
