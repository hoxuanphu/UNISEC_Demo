import type { LocalRoadAreaLink } from '../../data/localNetwork';
import type { LandslideArea } from '../../domain/landslides/landslideAreas';
import { roadCondition } from '../../domain/roads/roadConditions';
import { projectedPathLength } from '../../geo/pathGeometry';
import type { ProjectedPoint } from '../../geo/projection';
import { storageKeys } from '../../shared/storage/storageKeys';
import { markerSize, poiMetrics } from '../../terrain/poiFrame';
import { cautionWidth, roadColors, roadStroke } from '../../terrain/roadStyle';
import type { RoadSegment } from '../../types/dear';
import { defaultLayerAppearance, type MapCoverageLayers, type MapCoverageSpot } from './MapSceneModel';

export const LEGIBLE_AREA_PX = 8;
export const SELECTION_MAX_ZOOM = 16;
export const POINT_ZOOM = 15;
export const SELECTION_HALF_EXTENT_M = 600;

type Point = { x: number; y: number };

export function withMinimumExtent(points: readonly Point[], half = SELECTION_HALF_EXTENT_M): Point[] {
  const valid = points.filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
  if (!valid.length) return [];
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity;
  for (const point of valid) {
    left = Math.min(left, point.x);
    right = Math.max(right, point.x);
    bottom = Math.min(bottom, point.y);
    top = Math.max(top, point.y);
  }
  const cx = (left + right) / 2,
    cy = (bottom + top) / 2;
  if (right - left >= 2 * half && top - bottom >= 2 * half) return valid;
  return [...valid, { x: cx - half, y: cy - half }, { x: cx + half, y: cy + half }];
}

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

export function panelFitPadding(
  map: Rect,
  panel?: Rect
): { paddingTopLeft: [number, number]; paddingBottomRight: [number, number] } {
  const padding = { paddingTopLeft: [40, 40] as [number, number], paddingBottomRight: [40, 40] as [number, number] };
  if (
    !panel?.width ||
    !panel.height ||
    panel.right <= map.left ||
    panel.left >= map.right ||
    panel.bottom <= map.top ||
    panel.top >= map.bottom
  )
    return padding;
  const spaces = [
    { edge: 'right', width: panel.left - map.left, height: map.height },
    { edge: 'left', width: map.right - panel.right, height: map.height },
    { edge: 'top', width: map.width, height: map.bottom - panel.bottom },
    { edge: 'bottom', width: map.width, height: panel.top - map.top }
  ]
    .filter((space) => space.width >= 160 && space.height >= 160)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  switch (spaces[0]?.edge) {
    case 'right':
      padding.paddingBottomRight[0] = map.right - panel.left + 24;
      break;
    case 'left':
      padding.paddingTopLeft[0] = panel.right - map.left + 24;
      break;
    case 'top':
      padding.paddingTopLeft[1] = panel.bottom - map.top + 24;
      break;
    case 'bottom':
      padding.paddingBottomRight[1] = map.bottom - panel.top + 24;
      break;
  }
  return padding;
}

export function detailInset(host: HTMLElement): { right: number } {
  const map = host.getBoundingClientRect();
  const workspace = host.closest('.workspace');
  const dock =
    workspace?.querySelector<HTMLElement>('#response-details:not([hidden])') ??
    workspace?.querySelector<HTMLElement>(
      ':is(.household-card,.local-road-card,.local-area-card,.point-group-card):not([data-floating=true])'
    );
  if (!dock || !map.width || !map.height) return { right: 0 };
  const rect = dock.getBoundingClientRect();
  if (
    !rect.width ||
    !rect.height ||
    rect.bottom <= map.top ||
    rect.top >= map.bottom ||
    rect.left >= map.right ||
    rect.right <= map.left ||
    rect.width >= map.width * 0.6
  )
    return { right: 0 };
  return { right: Math.max(0, map.right - rect.left + 16) };
}

type Position = readonly [latitude: number, longitude: number];

export function overviewBounds(
  context: readonly Position[],
  visible: readonly Position[] = []
): [Position, Position] | null {
  let south = Infinity,
    north = -Infinity,
    west = Infinity,
    east = -Infinity;
  for (const positions of [context, visible])
    for (const [lat, lon] of positions) {
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85.05112878 || Math.abs(lon) > 180)
        continue;
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      west = Math.min(west, lon);
      east = Math.max(east, lon);
    }
  if (!Number.isFinite(south)) return null;
  return [
    [south - (north === south ? 0.001 : 0), west - (east === west ? 0.001 : 0)],
    [north + (north === south ? 0.001 : 0), east + (east === west ? 0.001 : 0)]
  ];
}

export function contextRoadStyle(
  road: RoadSegment,
  zoom: number,
  imagery: boolean,
  status: boolean,
  selected = false,
  networkOpacity = defaultLayerAppearance.networkOpacity
) {
  const condition = roadCondition(road);
  const warning = status && condition !== 'open';
  const detail = Math.max(0, Math.min(1, (zoom - 12) / 3));
  const statusWidth = condition === 'blocked' ? roadStroke.blocked : cautionWidth(zoom);
  return {
    color: warning
      ? condition === 'blocked'
        ? roadColors.blocked
        : roadColors.uncertain
      : imagery
        ? roadColors.reference
        : roadColors.networkTerrain,
    casing: selected && !(warning && condition === 'blocked') ? roadColors.inspectedCasing : roadColors.referenceCasing,
    weight: warning ? statusWidth : selected ? 3.5 : 1.6 + detail * 1.2,
    opacity:
      selected || warning
        ? 1
        : Math.min(1, ((0.5 + detail * 0.25) * networkOpacity) / defaultLayerAppearance.networkOpacity),
    dashed: warning && condition !== 'blocked',
    casingWidth: warning ? statusWidth + 1.2 : selected ? 5 : 2.8 + detail * 1.2
  };
}

export const landslideFillOpacityKey = storageKeys.landslideOpacity;
export const defaultLandslideFillOpacity = 0.22;

export function landslideFillOpacity(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : defaultLandslideFillOpacity;
}

export const landslideBoundaryColor = '#ffe36a';
export const landslideBoundaryCasing = '#3c3921';
export function landslideAreaStyle(
  a: Pick<LandslideArea, 'state' | 'review'>,
  selected = false,
  fillOpacity = defaultLandslideFillOpacity,
  compact = false
) {
  return {
    color: landslideBoundaryColor,
    weight: selected ? 3.5 : compact ? 1.6 : 2.5,
    dashArray: a.state === 'potential' ? '8 4' : undefined,
    fillOpacity: landslideFillOpacity(fillOpacity) * (compact && !selected ? 0.16 / defaultLandslideFillOpacity : 1),
    lineCap: 'round' as const,
    lineJoin: 'round' as const
  };
}

export function poiGeometry(
  selected = false,
  size = markerSize(false, false)
): { iconSize: [number, number]; iconAnchor: [number, number] } {
  const width = selected ? markerSize(false, true) : size,
    { half, tip, height } = poiMetrics(width, selected);
  return { iconSize: [width, height], iconAnchor: [half, tip] };
}

const coverageColour = { need: '#e53935', unverified: '#f29900', team: '#26a65b', rescued: '#9aa3ad' } as const;

export function createCoverageCanvas(
  host: HTMLElement,
  at: (point: Point) => Point | null,
  spots: () => readonly MapCoverageSpot[],
  layers: () => MapCoverageLayers,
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
        dot(context, p.x, p.y, 5.5, coverageColour.rescued);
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
      const tint = spot.kind === 'need' ? coverageColour.need : coverageColour.unverified;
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
        if (p) dot(context, p.x, p.y, 3.5, coverageColour.team);
      }
  };
  return { element: canvas, draw, dispose: () => canvas.remove() };
}

const TOLERANCE_M = 25;
const STEP_M = 20;
const SHARED = 0.9;

function distanceTo(p: ProjectedPoint, a: ProjectedPoint, b: ProjectedPoint): number {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function sampled(points: ProjectedPoint[]): ProjectedPoint[] {
  return points.flatMap((point, i) => {
    if (!i) return [point];
    const from = points[i - 1],
      steps = Math.max(1, Math.ceil(Math.hypot(point.x - from.x, point.y - from.y) / STEP_M));
    return Array.from({ length: steps }, (_, step) => ({
      x: from.x + ((point.x - from.x) * (step + 1)) / steps,
      y: from.y + ((point.y - from.y) * (step + 1)) / steps
    }));
  });
}

function follows(road: RoadSegment, others: RoadSegment[]): boolean {
  const points = sampled(road.points),
    allowed = points.length * (1 - SHARED);
  let apart = 0;
  for (const point of points) {
    const close = others.some((other) =>
      other.points.some((end, i) => i > 0 && distanceTo(point, other.points[i - 1], end) <= TOLERANCE_M)
    );
    if (!close && ++apart > allowed) return false;
  }
  return points.length > 1;
}

let lastDup: { roads: RoadSegment[]; context: RoadSegment[]; ids: Set<string> } | undefined;
const sameRoadArray = (a: RoadSegment[], b: RoadSegment[]) =>
  a.length === b.length && a.every((road, i) => road === b[i]);

export function duplicateRoadIds(roads: RoadSegment[], context: RoadSegment[]): Set<string> {
  if (lastDup && lastDup.context === context && sameRoadArray(lastDup.roads, roads)) return lastDup.ids;
  const ids = new Set(
    context
      .filter((road) => roadCondition(road) === 'open' && road.points.length > 1 && follows(road, roads))
      .map((road) => road.id)
  );
  lastDup = { roads, context, ids };
  return ids;
}

export type RoadCondition = 'blocked' | 'risk';
export type RoadConditionSign = { road: RoadSegment; point: Point; condition: RoadCondition };

function midwayProjected(points: Point[]): Point {
  let distance = projectedPathLength(points) / 2;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length > 0 && distance <= length)
      return { x: a.x + ((b.x - a.x) * distance) / length, y: a.y + ((b.y - a.y) * distance) / length };
    distance -= length;
  }
  return points[0];
}

export const HAZARD_SIGN_MERGE_M = 120;
const nearPoint = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) <= HAZARD_SIGN_MERGE_M;

export function roadConditionSigns(
  roads: RoadSegment[],
  areaLinks: LocalRoadAreaLink[] = [],
  hazards: Point[] = []
): RoadConditionSign[] {
  const runs: Array<{ sign: RoadConditionSign; endpoints: Point[] }> = [];
  const source = (road: RoadSegment) => road.sourceRoadId ?? road.id.split(':condition:')[0].split(':part:')[0];
  for (const road of roads) {
    const condition = roadCondition(road);
    if ((condition !== 'blocked' && condition !== 'risk') || road.points.length < 2) continue;
    const link = areaLinks.find(
      (item) =>
        item.areaId === road.landslideAreaId &&
        (road.id === item.roadId || road.id.startsWith(`${item.roadId}:condition:`))
    );
    const point = link?.roadPoint ?? midwayProjected(road.points);
    const endpoints = [road.points[0], road.points.at(-1)!];
    const run = runs.find(
      (run) =>
        source(run.sign.road) === source(road) &&
        run.sign.condition === condition &&
        endpoints.some((point) => run.endpoints.some((end) => Math.hypot(end.x - point.x, end.y - point.y) < 0.001))
    );
    if (run) {
      run.endpoints.push(...endpoints);
      if (road.landslideAreaId && !run.sign.road.landslideAreaId) run.sign = { road, point, condition };
      continue;
    }
    runs.push({ sign: { road, point, condition }, endpoints });
  }
  return runs.map((run) => run.sign).filter((sign) => !hazards.some((point) => nearPoint(point, sign.point)));
}

export function absorbedCondition(signs: RoadConditionSign[], hazard: Point): RoadCondition | undefined {
  const conditions = signs.filter((sign) => nearPoint(hazard, sign.point)).map((sign) => sign.condition);
  return conditions.includes('blocked') ? 'blocked' : conditions.includes('risk') ? 'risk' : undefined;
}

export const roadConditionSignLabel = (condition: RoadCondition, locale: 'vi' | 'en') =>
  locale === 'en'
    ? condition === 'blocked'
      ? 'Road blocked'
      : 'Landslide risk'
    : condition === 'blocked'
      ? 'Đường bị chặn'
      : 'Có nguy cơ sạt lở';

export function roadConditionSvg(condition: RoadCondition): string {
  const shape =
    condition === 'blocked'
      ? `<circle cx="12" cy="12" r="11" fill="${roadColors.blockedSymbol}" stroke="white" stroke-width="2"/><rect x="6" y="10.5" width="12" height="3" rx=".6" fill="white"/>`
      : `<path d="M12 2 23 21H1Z" fill="${roadColors.riskSymbol}" stroke="white" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 8v6" stroke="white" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17.5" r="1.2" fill="white"/>`;
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${shape}</svg>`;
}

type PlaceSymbols = {
  layers: Record<string, boolean>;
  communities: readonly { projected: Point }[];
  responseSites?: readonly { kind: string; projected: Point }[];
};

export function hasRoutePlaceSymbol(point: Point, scene?: PlaceSymbols): boolean {
  if (!scene) return false;
  const same = (place: { projected: Point }) =>
    Math.hypot(place.projected.x - point.x, place.projected.y - point.y) < 2;
  return (
    Boolean(scene.layers.communities && scene.communities.some(same)) ||
    Boolean(scene.responseSites?.some((site) => scene.layers[site.kind] && same(site)))
  );
}
