import { presentationRasterUrl } from './presentationRaster';
import type { ImageryLoadState } from './ImageryStatus';
import { createImageOverlay, type LeafletImageOverlay, type LeafletMap } from '../../map-engine/leaflet';
import { overviewRasters, overviewTooCoarse, type ImageryRaster } from './analysisImagery';

/** Web Mercator renderings as exact Leaflet image overlays in one pane. Opens with the overview;
 * the original replaces it once the map is zoomed in far enough to show its detail. */
export function createAnalysisOverlay2d(
  map: LeafletMap,
  pane: string,
  alt: string,
  onStatus: (state: ImageryLoadState) => void = () => {}
) {
  let overlays: LeafletImageOverlay[] = [],
    run: AbortController | null = null,
    rasters: ImageryRaster[] = [],
    key = '',
    detail: 'none' | 'overview' | 'full' = 'none',
    latestOpacity = 1;
  const clear = () => {
    overlays.forEach((overlay) => overlay.remove());
    overlays = [];
  };
  const needsFull = () => {
    const { lat } = map.getCenter();
    const metres = (40075016.7 * Math.cos((lat * Math.PI) / 180)) / 256 / 2 ** map.getZoom();
    return overviewTooCoarse(rasters, metres / (window.devicePixelRatio || 1));
  };
  const load = (level: 'overview' | 'full', source: ImageryRaster[]) => {
    detail = level;
    run?.abort();
    const current = new AbortController();
    run = current;
    const failed = () => {
      if (current.signal.aborted) return;
      // The overview on screen stays valid; the next zoom asks for the original again.
      if (overlays.length) detail = 'overview';
      else {
        key = '';
        detail = 'none';
        onStatus('error');
      }
    };
    void Promise.all(source.map((raster) => presentationRasterUrl(raster, current.signal))).then((urls) => {
      if (current.signal.aborted) return;
      const previous = overlays;
      overlays = urls.map((url, index) =>
        createImageOverlay(url, source[index].web.latLngBounds, {
          pane,
          opacity: latestOpacity,
          interactive: false,
          alt
        })
          .on('load', () => {
            if (index === urls.length - 1) previous.forEach((overlay) => overlay.remove());
          })
          .on('error', () => {
            previous.forEach((overlay) => overlay.remove());
            clear();
            failed();
          })
          .addTo(map)
      );
      onStatus('ready');
      refine();
    }, failed);
  };
  function refine() {
    if (detail === 'overview' && overlays.length && needsFull()) load('full', rasters);
  }
  map.on('zoomend', refine);
  return {
    set(next: ImageryRaster[], opacity: number) {
      latestOpacity = opacity;
      const nextKey = next.map((raster) => raster.web.sha256).join(',');
      if (nextKey === key) {
        overlays.forEach((overlay) => overlay.setOpacity(opacity));
        if (!next.length) onStatus('off');
        return;
      }
      key = nextKey;
      rasters = next;
      detail = 'none';
      run?.abort();
      clear();
      if (!next.length) {
        onStatus('off');
        return;
      }
      onStatus('loading');
      const overview = overviewRasters(next);
      if (overview) load('overview', overview);
      else load('full', next);
    },
    dispose() {
      run?.abort();
      map.off('zoomend', refine);
      clear();
    }
  };
}
