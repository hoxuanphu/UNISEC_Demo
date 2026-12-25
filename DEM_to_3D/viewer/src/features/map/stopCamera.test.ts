import type L from 'leaflet';
import { describe, expect, it, vi } from 'vitest';
import { stopCamera } from './stopCamera';

const fakeMap = (animating: boolean) => ({ stop: vi.fn(), _animatingZoom: animating, _onZoomTransitionEnd: vi.fn() });

describe('stopCamera', () => {
  it('completes a running zoom animation, which would swallow the next view change', () => {
    const map = fakeMap(true);
    stopCamera(map as unknown as L.Map);
    expect(map.stop).toHaveBeenCalledOnce();
    expect(map._onZoomTransitionEnd).toHaveBeenCalledOnce();
  });
  it('leaves an idle map alone', () => {
    const map = fakeMap(false);
    stopCamera(map as unknown as L.Map);
    expect(map._onZoomTransitionEnd).not.toHaveBeenCalled();
  });
});
