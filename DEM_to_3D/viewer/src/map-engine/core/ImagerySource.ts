import profile from './basemap-tone.json';

export type MapTileCoord = { z: number; x: number; y: number };

export type LocalMapSource = {
  schemaVersion: 1;
  provenance?: { context?: { sha256?: string } };
  imagery: { url: string; maxZoom: number; credit: string; name: string };
  terrain: { url: string; maxZoom: number };
  elevation: { url: string; tiles: MapTileCoord[] };
  bounds: [number, number, number, number];
};

let currentLocalMap: LocalMapSource | null = null;
const validTemplate = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\/offline-map\/[a-zA-Z0-9_./{}-]+$/.test(value) &&
  !value.includes('..') &&
  !value.includes('//') &&
  ['{z}', '{x}', '{y}'].every((token) => value.includes(token));
const validZoom = (value: number) => Number.isInteger(value) && value >= 0 && value <= 18;
const tileKey = (tile: MapTileCoord) => `${tile.z}/${tile.x}/${tile.y}`;

export function validateLocalMapSource(value: unknown): LocalMapSource {
  const source = value as LocalMapSource;
  if (
    !source ||
    source.schemaVersion !== 1 ||
    !validTemplate(source.imagery?.url) ||
    !validTemplate(source.terrain?.url) ||
    !validTemplate(source.elevation?.url) ||
    ![source.imagery.maxZoom, source.terrain.maxZoom].every(validZoom) ||
    typeof source.imagery.credit !== 'string' ||
    typeof source.imagery.name !== 'string' ||
    !Array.isArray(source.bounds) ||
    source.bounds.length !== 4 ||
    !source.bounds.every(Number.isFinite) ||
    source.bounds[0] >= source.bounds[2] ||
    source.bounds[1] >= source.bounds[3] ||
    source.bounds[0] < -180 ||
    source.bounds[2] > 180 ||
    source.bounds[1] < -85.0511 ||
    source.bounds[3] > 85.0511 ||
    !Array.isArray(source.elevation.tiles) ||
    !source.elevation.tiles.length ||
    source.elevation.tiles.length > 128 ||
    !source.elevation.tiles.every(
      (tile) =>
        Number.isInteger(tile.z) &&
        tile.z >= 0 &&
        tile.z <= 14 &&
        [tile.x, tile.y].every((n) => Number.isInteger(n) && n >= 0 && n < 2 ** tile.z)
    ) ||
    new Set(source.elevation.tiles.map((tile) => tile.z)).size !== 1 ||
    new Set(source.elevation.tiles.map(tileKey)).size !== source.elevation.tiles.length
  ) {
    throw new Error('Invalid local map package');
  }
  return source;
}

export const localMapSource = () => currentLocalMap;
export function setLocalMapSource(value: LocalMapSource | null) {
  currentLocalMap = value;
}
export const tileUrl = (template: string, tile: MapTileCoord) =>
  template.replaceAll('{z}', String(tile.z)).replaceAll('{x}', String(tile.x)).replaceAll('{y}', String(tile.y));

export const defaultImagerySource = {
  url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  name: 'Esri World Imagery',
  credit: 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  link: 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer',
  maxNativeZoom: 18,
  custom: false
};

export const basemapTileOptions = { keepBuffer: 4, updateWhenIdle: false, updateWhenZooming: false } as const;

const env = import.meta.env;
const customUrl = String(env.VITE_DEAR_IMAGERY_URL ?? '');
const enabled =
  /^https:\/\//.test(customUrl) &&
  ['{z}', '{x}', '{y}'].every((token) => customUrl.includes(token)) &&
  !!env.VITE_DEAR_IMAGERY_ATTRIBUTION;

export const internetImagerySource = {
  url: enabled ? customUrl : defaultImagerySource.url,
  name: enabled ? String(env.VITE_DEAR_IMAGERY_NAME || 'Ảnh nền') : defaultImagerySource.name,
  credit: enabled ? String(env.VITE_DEAR_IMAGERY_ATTRIBUTION) : defaultImagerySource.credit,
  link: enabled
    ? /^https:\/\//.test(String(env.VITE_DEAR_IMAGERY_LINK))
      ? String(env.VITE_DEAR_IMAGERY_LINK)
      : undefined
    : defaultImagerySource.link,
  maxNativeZoom: enabled
    ? Math.max(1, Math.min(22, Math.floor(Number(env.VITE_DEAR_IMAGERY_MAX_ZOOM) || 18)))
    : defaultImagerySource.maxNativeZoom,
  custom: enabled
};

let usedInternetDetail = false;
export const noteInternetDetail = () => {
  usedInternetDetail = true;
};

export const imagerySource = {
  get url() {
    return localMapSource()?.imagery.url ?? internetImagerySource.url;
  },
  set url(value: string) {
    internetImagerySource.url = value;
  },
  get maxNativeZoom() {
    return localMapSource()?.imagery.maxZoom ?? internetImagerySource.maxNativeZoom;
  },
  get name() {
    return localMapSource()?.imagery.name ?? internetImagerySource.name;
  },
  get credit() {
    const local = localMapSource();
    return local
      ? local.imagery.credit + (usedInternetDetail ? '; ' + internetImagerySource.credit : '')
      : internetImagerySource.credit;
  },
  get link() {
    return localMapSource() ? undefined : internetImagerySource.link;
  },
  get custom() {
    return localMapSource() ? false : internetImagerySource.custom;
  }
};

export const terrainTileSource = () =>
  localMapSource()?.terrain ?? {
    url: 'https://tiles.maps.eox.at/wmts/1.0.0/terrain-light_3857/default/g/{z}/{y}/{x}.jpg',
    maxZoom: 14
  };

let retryAfter = 0;
export const internetDetailAvailable = () =>
  !!localMapSource() && typeof navigator !== 'undefined' && navigator.onLine !== false && Date.now() >= retryAfter;
export const deferInternetDetail = () => {
  retryAfter = Date.now() + 30000;
};
export const detailMaxZoom = () =>
  internetDetailAvailable() ? internetImagerySource.maxNativeZoom : imagerySource.maxNativeZoom;
export const detailTileTemplate = (zoom: number): string | null => {
  const local = localMapSource();
  if (local) {
    if (internetDetailAvailable()) return internetImagerySource.url;
    return zoom <= local.imagery.maxZoom ? local.imagery.url : null;
  }
  return imagerySource.url;
};
export const reconnectInternetDetail = () => {
  retryAfter = 0;
};
export function parentImageryTiles(tiles: MapTileCoord[], maxZoom: number): MapTileCoord[] {
  const parents = new Map<string, MapTileCoord>();
  tiles.forEach((tile) => {
    const zoom = Math.min(tile.z, maxZoom),
      scale = 2 ** (tile.z - zoom);
    const parent = { z: zoom, x: Math.floor(tile.x / scale), y: Math.floor(tile.y / scale) };
    parents.set(`${parent.z}/${parent.x}/${parent.y}`, parent);
  });
  return [...parents.values()];
}

export function createTileProgress() {
  const tiles = new Map<object, 'pending' | 'loaded' | 'failed'>();
  return {
    reset: () => tiles.clear(),
    forget: (tile: object) => {
      tiles.delete(tile);
    },
    start: (tile: object) => {
      tiles.set(tile, 'pending');
    },
    settle: (tile: object, ok: boolean) => {
      if (tiles.has(tile)) tiles.set(tile, ok ? 'loaded' : 'failed');
    },
    snapshot: () => {
      const values = [...tiles.values()];
      const loaded = values.filter((value) => value === 'loaded').length;
      const failed = values.includes('failed');
      const total = tiles.size;
      const status: 'loading' | 'ready' | 'partial' | 'error' = failed
        ? loaded
          ? 'partial'
          : 'error'
        : total > 0 && loaded === total
          ? 'ready'
          : 'loading';
      return { loaded, total, status };
    }
  };
}

export type BasemapTone = readonly number[];
export const basemapTones = { online: profile.esri.gamma, prepared: profile.prepared.gamma };
export function contextBasemapTone(source: LocalMapSource | null = localMapSource()): BasemapTone {
  if (!source) return basemapTones.online;
  return source.provenance?.context?.sha256 === profile.context.sourceSha256 ? profile.context.gamma : [1, 1, 1];
}
export const preparedToneAssetId = profile.preparedAssetId;
export function tonedChannel(value: number, gamma: number): number {
  return 255 * Math.pow(Math.max(0, Math.min(255, value)) / 255, gamma);
}

export const supportsBasemapTone = (layers: ReadonlyArray<{ kind: string; mosaic?: { web: { sha256: string } } }>) =>
  layers.some((layer) => layer.kind === 'optical' && layer.mosaic?.web.sha256 === profile.planetSha256);

export function featherCoverageAlpha(
  image: { data: Uint8ClampedArray; width: number; height: number },
  radiusPx: number
): void {
  for (const _step of coverageFeatherSteps(image, radiusPx)) {
    /* Complete synchronously for small fixtures. */
  }
}

function* coverageFeatherSteps(image: { data: Uint8ClampedArray; width: number; height: number }, radiusPx: number) {
  const radius = Math.min(32, Math.max(0, Math.round(radiusPx)));
  if (!radius) return;
  const { data, width, height } = image,
    limit = radius + 1,
    distances = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      distances[i] =
        data[i * 4 + 3] === 0
          ? 0
          : Math.min(
              limit,
              x === 0 || y === 0 ? 1 : limit,
              x ? distances[i - 1] + 1 : limit,
              y ? distances[i - width] + 1 : limit
            );
    }
    if (y % 32 === 31) yield;
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      distances[i] = Math.min(
        distances[i],
        x === width - 1 || y === height - 1 ? 1 : limit,
        x < width - 1 ? distances[i + 1] + 1 : limit,
        y < height - 1 ? distances[i + width] + 1 : limit
      );
    }
    if (y % 32 === 0) yield;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (distances[i] <= radius) {
        const t = Math.max(0, (distances[i] - 0.5) / radius);
        data[i * 4 + 3] = Math.round(data[i * 4 + 3] * t * t * (3 - 2 * t));
      }
    }
    if (y % 32 === 31) yield;
  }
}

export async function featherCoverageAlphaAsync(
  image: { data: Uint8ClampedArray; width: number; height: number },
  radiusPx: number,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  let started = performance.now();
  for (const _step of coverageFeatherSteps(image, radiusPx)) {
    signal?.throwIfAborted();
    if (performance.now() - started >= 8) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      started = performance.now();
    }
  }
  signal?.throwIfAborted();
}

export async function softenCoverageEdgeAsync(
  canvas: HTMLCanvasElement,
  metresPerPixel: number,
  signal?: AbortSignal
): Promise<void> {
  if (!(metresPerPixel > 0)) return;
  signal?.throwIfAborted();
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return;
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  await featherCoverageAlphaAsync(pixels, 30 / metresPerPixel, signal);
  context.putImageData(pixels, 0, 0);
}
