import type { ScenarioAsset } from '../../data/scenarioManifest';
import { verifiedAssetBytes } from '../../data/ScenarioRepository';

export type ImageryLoadState = 'off' | 'loading' | 'ready' | 'error';

type Bounds = [number, number, number, number];
type LatLngBounds = [[number, number], [number, number]];
type Overview = { overview?: ScenarioAsset & { width: number } };

export type ImageryRaster = {
  /** Terrain CRS rendering: linear UVs on the 3D surface. */
  terrain: ScenarioAsset & Overview & { bounds: Bounds; width: number };
  /** EPSG:3857 rendering: exact Leaflet image overlay. */
  web: ScenarioAsset & Overview & { latLngBounds: LatLngBounds };
};

/** The same scene drawn from its overviews, or null when any raster lacks one. */
export function overviewRasters(rasters: ImageryRaster[]): ImageryRaster[] | null {
  const smaller = rasters.flatMap(({ terrain, web }) =>
    terrain.overview && web.overview
      ? [
          {
            terrain: { ...terrain, ...terrain.overview, overview: undefined },
            web: { ...web, ...web.overview, overview: undefined }
          }
        ]
      : []
  );
  return rasters.length && smaller.length === rasters.length ? smaller : null;
}

/** True once a screen pixel covers clearly less ground than an overview pixel. */
export function overviewTooCoarse(rasters: ImageryRaster[], groundMetresPerPixel: number): boolean {
  return rasters.some(({ terrain }) => {
    const pixel = terrain.overview && (terrain.bounds[2] - terrain.bounds[0]) / terrain.overview.width;
    return !pixel || groundMetresPerPixel < pixel * 0.75;
  });
}

/** Checksummed bytes become object URLs once per asset and are shared by 2D, 3D and GIS maps. */
const objectUrls = new Map<string, Promise<string>>();
export function rasterUrl(asset: ScenarioAsset, signal: AbortSignal): Promise<string> {
  let url = objectUrls.get(asset.sha256);
  if (!url) {
    url = verifiedAssetBytes(asset, new AbortController().signal).then((bytes) =>
      URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }))
    );
    url.catch(() => objectUrls.delete(asset.sha256));
    objectUrls.set(asset.sha256, url);
  }
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    url!.then(resolve, reject);
  });
}
