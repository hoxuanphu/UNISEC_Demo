import { describe, expect, it, vi } from 'vitest';
import { createMapEventBus } from '../core/MapEvents';
import { defaultDrawingOrder, drawingLayerRank, mapLayerOrder, mapPane } from '../core/LayerOrder';
import { createLeafletEngineWithFactory, type LeafletMapLike } from './lifecycle';

function createFakeMap() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const panes = new Map<string, { style: Record<string, string> }>();
  let center: [number, number] = [21.72, 104.03];
  let zoom = 12;
  let removed = false;
  const map = {
    _animatingZoom: false,
    _onZoomTransitionEnd: vi.fn(),
    getCenter: () => ({ lat: center[0], lng: center[1] }),
    getZoom: () => zoom,
    setView: vi.fn((nextCenter: [number, number] | { lat: number; lng: number }, nextZoom?: number) => {
      center = Array.isArray(nextCenter) ? [nextCenter[0], nextCenter[1]] : [nextCenter.lat, nextCenter.lng];
      if (typeof nextZoom === 'number') zoom = nextZoom;
      return map;
    }),
    fitBounds: vi.fn((bounds: unknown) => {
      void bounds;
      zoom = 15;
      return map;
    }),
    panTo: vi.fn((nextCenter: [number, number] | { lat: number; lng: number }) => {
      center = Array.isArray(nextCenter) ? [nextCenter[0], nextCenter[1]] : [nextCenter.lat, nextCenter.lng];
      return map;
    }),
    invalidateSize: vi.fn(() => map),
    stop: vi.fn(() => map),
    createPane: vi.fn((name: string) => {
      const pane = { style: {} as Record<string, string> };
      panes.set(name, pane);
      return pane as unknown as HTMLElement;
    }),
    getPane: vi.fn((name: string) => panes.get(name) as unknown as HTMLElement | undefined),
    on: vi.fn((events: string, fn: (...args: unknown[]) => void) => {
      for (const name of events.split(/\s+/).filter(Boolean)) {
        const set = listeners.get(name) ?? new Set();
        set.add(fn);
        listeners.set(name, set);
      }
      return map;
    }),
    off: vi.fn((events: string, fn: (...args: unknown[]) => void) => {
      for (const name of events.split(/\s+/).filter(Boolean)) {
        listeners.get(name)?.delete(fn);
      }
      return map;
    }),
    remove: vi.fn(() => {
      removed = true;
      listeners.clear();
    }),
    get removed() {
      return removed;
    },
    get listenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    emit(name: string) {
      for (const fn of listeners.get(name) ?? []) fn();
    },
    panes
  };
  return map;
}

describe('T11 map-engine core & LeafletEngine', () => {
  it('provides ordered pane definitions and map event bus cleanup', () => {
    expect(defaultDrawingOrder).toEqual(['roads', 'reference', 'landslides', 'boundary']);
    expect(mapPane('roads')).toBe('dear-roads');
    expect(drawingLayerRank('roads')).toBeGreaterThan(drawingLayerRank('landslides'));
    expect(mapLayerOrder.roadStatus).toBeGreaterThan(mapLayerOrder.route);

    const bus = createMapEventBus();
    const hits: string[] = [];
    const off = bus.on('select', (hit) => hits.push(`${hit.type}:${hit.id}`));
    bus.emit('select', { type: 'road', id: 'R1' });
    off();
    bus.emit('select', { type: 'road', id: 'R2' });
    expect(hits).toEqual(['road:R1']);
  });

  it('keeps pan/zoom state independent across two comparison engines and syncs camera cleanly', () => {
    const mapA = createFakeMap();
    const mapB = createFakeMap();
    const engineA = createLeafletEngineWithFactory(mapA as unknown as LeafletMapLike);
    const engineB = createLeafletEngineWithFactory(mapB as unknown as LeafletMapLike);

    engineA.setView([21.75, 104.04], 14);
    engineB.setView([21.79, 104.08], 16);

    expect(engineA.getCamera()).toEqual({ center: [21.75, 104.04], zoom: 14 });
    expect(engineB.getCamera()).toEqual({ center: [21.79, 104.08], zoom: 16 });

    // Camera sync copies pose explicitly without coupling later pan/zoom.
    engineB.setCamera(engineA.getCamera());
    expect(engineB.getCamera()).toEqual({ center: [21.75, 104.04], zoom: 14 });
    engineA.panTo([21.76, 104.05]);
    expect(engineA.getCamera().center).toEqual([21.76, 104.05]);
    expect(engineB.getCamera().center).toEqual([21.75, 104.04]);

    engineA.dispose();
    engineB.dispose();
  });

  it('tracks listeners, clears animatingZoom on 2D/3D teardown and supports safe dialog reopen', () => {
    const firstMap = createFakeMap();
    firstMap._animatingZoom = true;
    const engine1 = createLeafletEngineWithFactory(firstMap as unknown as LeafletMapLike);
    engine1.createOrderedPanes();
    expect(Number(firstMap.panes.get('dear-roads')?.style.zIndex)).toBeGreaterThan(
      Number(firstMap.panes.get('dear-landslides')?.style.zIndex)
    );

    const moved = vi.fn();
    engine1.on('moveend zoomend', moved);
    expect(firstMap.listenerCount).toBe(2);
    firstMap.emit('moveend');
    expect(moved).toHaveBeenCalledTimes(1);

    // Safe disposal clears _animatingZoom, detaches tracked listeners, removes map, and is idempotent.
    engine1.dispose();
    engine1.dispose();
    expect(engine1.isDisposed()).toBe(true);
    expect(firstMap._animatingZoom).toBe(false);
    expect(firstMap.stop).toHaveBeenCalledTimes(1);
    expect(firstMap.remove).toHaveBeenCalledTimes(1);
    expect(firstMap.listenerCount).toBe(0);

    // Reopening a dialog mounts a fresh independent instance cleanly.
    const secondMap = createFakeMap();
    const engine2 = createLeafletEngineWithFactory(secondMap as unknown as LeafletMapLike);
    expect(engine2.isDisposed()).toBe(false);
    engine2.setView([21.73, 104.02], 13);
    expect(engine2.getCamera()).toEqual({ center: [21.73, 104.02], zoom: 13 });
    engine2.dispose();
    expect(secondMap.removed).toBe(true);
  });
});
