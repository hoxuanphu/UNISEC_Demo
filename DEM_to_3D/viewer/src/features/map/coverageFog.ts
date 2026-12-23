import type * as L from 'leaflet';
import type { CoverageLayers, CoverageSpot } from '../presence/rescueCoverage';
type Point = { x: number; y: number };
const colour = { need: '#e53935', unverified: '#f29900', team: '#26a65b', rescued: '#9aa3ad' } as const;

/** One canvas painter shared by the overview and optional main-map coverage. */
export function createCoverageCanvas(
  host: HTMLElement,
  at: (point: Point) => Point | null,
  spots: () => readonly CoverageSpot[],
  layers: () => CoverageLayers,
  rescued: () => readonly Point[],
  signals = true,
  opacity = 0.6
) {
  const canvas = document.createElement('canvas');
  canvas.className = signals ? 'coverage-fog' : 'rescue-coverage-mask';
  host.append(canvas);
  const radius = (point: Point, metres: number) => {
    const a = at(point),
      b = at({ x: point.x + metres, y: point.y });
    return a && b ? Math.max(3, Math.hypot(a.x - b.x, a.y - b.y)) : 0;
  };
  const dot = (context: CanvasRenderingContext2D, x: number, y: number, size: number, fill: string) => {
    context.beginPath();
    context.arc(x, y, size, 0, Math.PI * 2);
    context.fillStyle = fill;
    context.fill();
    context.lineWidth = 1.5;
    context.strokeStyle = '#fff';
    context.stroke();
  };
  const draw = () => {
    const size = { x: host.clientWidth, y: host.clientHeight },
      ratio = window.devicePixelRatio || 1;
    if (!size.x || !size.y) return;
    const width = Math.round(size.x * ratio),
      height = Math.round(size.y * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.style.width = `${size.x}px`;
    canvas.style.height = `${size.y}px`;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, size.x, size.y);
    const shown = layers(),
      all = spots();
    if (shown.fog) {
      context.fillStyle = `rgba(10, 16, 14, ${opacity})`;
      context.fillRect(0, 0, size.x, size.y);
      // Lift the fog with soft edges where a team has been or is.
      context.globalCompositeOperation = 'destination-out';
      for (const spot of all) {
        if (spot.kind !== 'reached' && spot.kind !== 'team') continue;
        const p = at(spot.point),
          r = radius(spot.point, spot.radiusM);
        if (!p || !r) continue;
        const gradient = context.createRadialGradient(p.x, p.y, r * 0.6, p.x, p.y, r);
        gradient.addColorStop(0, 'rgba(0,0,0,1)');
        gradient.addColorStop(1, 'rgba(0,0,0,0)');
        context.fillStyle = gradient;
        context.beginPath();
        context.arc(p.x, p.y, r, 0, Math.PI * 2);
        context.fill();
      }
      context.globalCompositeOperation = 'source-over';
      // A road patrol nearby does not establish access across a cut to the huts.
      // Keep those last-approach areas shaded until access/rescue is recorded.
      for (const spot of all) {
        if (!spot.accessPending) continue;
        const p = at(spot.point),
          r = radius(spot.point, spot.radiusM);
        if (!p || !r) continue;
        const gradient = context.createRadialGradient(p.x, p.y, r * 0.25, p.x, p.y, r);
        gradient.addColorStop(0, `rgba(10,16,14,${opacity})`);
        gradient.addColorStop(1, 'rgba(10,16,14,0)');
        context.fillStyle = gradient;
        context.beginPath();
        context.arc(p.x, p.y, r, 0, Math.PI * 2);
        context.fill();
      }
    }
    if (!signals) return;
    if (shown.rescued)
      for (const point of rescued()) {
        const p = at(point);
        if (!p) continue;
        dot(context, p.x, p.y, 5.5, colour.rescued);
        context.beginPath();
        context.moveTo(p.x - 3, p.y);
        context.lineTo(p.x - 1, p.y + 2);
        context.lineTo(p.x + 3, p.y - 2);
        context.strokeStyle = '#fff';
        context.lineWidth = 1.5;
        context.stroke();
      }
    for (const spot of all) {
      if (spot.kind !== 'need' && spot.kind !== 'unverified') continue;
      if (spot.kind === 'need' ? !shown.need : !shown.unverified) continue;
      const p = at(spot.point),
        r = radius(spot.point, spot.radiusM);
      if (!p) continue;
      const tint = spot.kind === 'need' ? colour.need : colour.unverified;
      // A soft halo shows the signal through the fog; the dot marks where it is.
      const gradient = context.createRadialGradient(p.x, p.y, 0, p.x, p.y, Math.max(r, 8));
      gradient.addColorStop(0, `${tint}99`);
      gradient.addColorStop(1, `${tint}00`);
      context.fillStyle = gradient;
      context.beginPath();
      context.arc(p.x, p.y, Math.max(r, 8), 0, Math.PI * 2);
      context.fill();
      dot(context, p.x, p.y, 3.5, tint);
    }
    if (shown.team)
      for (const spot of all) {
        if (spot.kind !== 'team') continue;
        const p = at(spot.point);
        if (p) dot(context, p.x, p.y, 3.5, colour.team);
      }
  };
  return { element: canvas, draw, dispose: () => canvas.remove() };
}

export function addCoverageFog(
  map: L.Map,
  toLatLng: (point: Point) => L.LatLng | null,
  spots: () => readonly CoverageSpot[],
  layers: () => CoverageLayers,
  rescued: () => readonly Point[],
  signals = true
) {
  const painter = createCoverageCanvas(
    map.getContainer(),
    (point) => {
      if (typeof map.getZoom() !== 'number') return null;
      const at = toLatLng(point);
      return at ? map.latLngToContainerPoint(at) : null;
    },
    spots,
    layers,
    rescued,
    signals,
    signals ? 0.6 : 0.32
  );
  // Keep the mask and the viewport in the SAME map-pane stacking context.
  // A canvas appended above the whole map container would dim even a higher-ranked viewport.
  const name = signals ? 'dear-coverage-signals' : 'dear-rescue-coverage';
  const pane = map.getPane(name) ?? map.createPane(name);
  pane.style.zIndex = signals ? '450' : '250';
  pane.style.pointerEvents = 'none';
  pane.append(painter.element);
  const draw = () => {
    if (typeof map.getZoom() !== 'number') return;
    const offset = map.containerPointToLayerPoint([0, 0]);
    painter.element.style.transform = `translate(${offset.x}px,${offset.y}px)`;
    painter.draw();
  };
  map.on('load move zoom resize viewreset', draw);
  draw();
  return {
    draw,
    dispose: () => {
      map.off('load move zoom resize viewreset', draw);
      painter.dispose();
    }
  };
}
