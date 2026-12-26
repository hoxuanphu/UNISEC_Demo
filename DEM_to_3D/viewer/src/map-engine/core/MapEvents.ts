export type OverlayHit =
  | { type: 'community'; id: string }
  | { type: 'road'; id: string }
  | { type: 'hazard'; id: string }
  | { type: 'poi'; id: string }
  | { type: 'aoi'; id: string };

/** Right-click on the map: the object under the pointer, if any, and its WGS84 position. */
export type MapContextRequest = {
  clientX: number;
  clientY: number;
  latitude: number;
  longitude: number;
  hit: OverlayHit | null;
  /** Zoom in around this position (object positions use a street-level zoom). */
  zoomHere: () => void;
};

export type MapCameraPose = {
  center: [latitude: number, longitude: number];
  zoom: number;
};

export type MapBoundsTuple = [[south: number, west: number], [north: number, east: number]];

export type MapEventPayloadMap = {
  select: OverlayHit;
  camera: MapCameraPose;
  contextMenu: MapContextRequest;
  dispose: undefined;
};

export interface MapEventBus {
  on<K extends keyof MapEventPayloadMap>(event: K, listener: (payload: MapEventPayloadMap[K]) => void): () => void;
  emit<K extends keyof MapEventPayloadMap>(event: K, payload: MapEventPayloadMap[K]): void;
  clear(): void;
}

/** Lightweight renderer-neutral event bus shared by 2D Leaflet and 3D Three.js engines. */
export function createMapEventBus(): MapEventBus {
  const listeners = new Map<keyof MapEventPayloadMap, Set<(payload: unknown) => void>>();
  return {
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as (payload: unknown) => void);
      listeners.set(event, set);
      return () => {
        set.delete(listener as (payload: unknown) => void);
      };
    },
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    clear() {
      listeners.clear();
    }
  };
}
