import * as THREE from 'three';
import { projectedToPixel, projectedToWgs84, sceneToProjected } from '../../terrain/coordinate';
import { bilinearElevation } from '../../terrain/elevationGrid';
import type { LoadedModel, TerrainMetadata, TerrainPoint } from '../../types/terrain';
import type { OverlayHit } from '../core';
import type { ModelEntry } from './TerrainResources';

export function sampleModel(
  model: LoadedModel,
  localPoint: THREE.Vector3
): {
  projected: { x: number; y: number };
  elevation: number;
  row: number;
  column: number;
  interpolated: boolean;
} | null {
  if (!model.metadata) return null;
  const converted = sceneToProjected(model.metadata, localPoint);
  const pixel = projectedToPixel(model.metadata, converted.projected.x, converted.projected.y);
  const sampled = model.grid
    ? bilinearElevation(model.grid, model.metadata, converted.projected.x, converted.projected.y)
    : { elevation: undefined, row: Math.round(pixel.row), column: Math.round(pixel.column), interpolated: false };
  return {
    projected: converted.projected,
    elevation: sampled.elevation ?? converted.elevation,
    row: sampled.row,
    column: sampled.column,
    interpolated: sampled.interpolated
  };
}

/** Match depth-tested layers: a hidden road/area behind terrain must not intercept a ground click. */
export function isOcclusionVisible(
  hitDistance: number,
  groundDistance: number | undefined,
  tolerance: number
): boolean {
  return groundDistance === undefined || hitDistance <= groundDistance + tolerance;
}

export function createTerrainPicking({
  domElement,
  host,
  camera,
  entries,
  maxDimension,
  getScenarioOverlayGroup,
  getMappedAreaGroup,
  getContextAreaGroup,
  isMeasureMode,
  isFlyoverActive,
  getPointPick,
  onSelectOverlayHit,
  onSelectMappedArea,
  onSelectContextArea,
  onPickGround,
  onInterruptTransition
}: {
  domElement: HTMLCanvasElement;
  host: HTMLElement;
  camera: THREE.Camera;
  entries: readonly ModelEntry[];
  maxDimension: number;
  getScenarioOverlayGroup: () => THREE.Group | null;
  getMappedAreaGroup: () => THREE.Group | null;
  getContextAreaGroup: () => THREE.Group | null;
  isMeasureMode: () => boolean;
  isFlyoverActive: () => boolean;
  getPointPick: () => { active?: boolean; onPick?: (latitude: number, longitude: number, roadId?: string) => void };
  onSelectOverlayHit: () => ((hit: OverlayHit) => void) | undefined;
  onSelectMappedArea: () => ((id: string) => void) | undefined;
  onSelectContextArea: () => ((id: string) => void) | undefined;
  onPickGround: () => ((point: TerrainPoint, metadata: TerrainMetadata) => void) | undefined;
  onInterruptTransition: () => void;
}): { dispose: () => void } {
  const meshEntries = new Map<THREE.Object3D, ModelEntry>();
  entries.forEach((entry) => entry.meshes.forEach((mesh) => meshEntries.set(mesh, entry)));

  const raycaster = new THREE.Raycaster();
  raycaster.params.Line2 = { threshold: window.matchMedia('(pointer: coarse)').matches ? 20 : 12 };
  raycaster.firstHitOnly = true;
  const terrainMeshes = entries.flatMap((entry) => entry.meshes);
  const pointer = new THREE.Vector2();

  let pointerStart: { x: number; y: number } | null = null;
  let dragged = false;
  let hoverFrame = 0;
  let hoverPosition: { clientX: number; clientY: number } | null = null;

  const setRay = (position: { clientX: number; clientY: number }): void => {
    const rect = domElement.getBoundingClientRect();
    pointer.x = ((position.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((position.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
  };

  const visibleIntersection = (objects: THREE.Object3D[]): THREE.Intersection | undefined => {
    const hit = raycaster.intersectObjects(objects, true)[0];
    if (!hit) return undefined;
    const ground = raycaster.intersectObjects(terrainMeshes, false)[0];
    const tolerance = Math.max(1, maxDimension / Math.max(1, host.clientHeight));
    return isOcclusionVisible(hit.distance, ground?.distance, tolerance) ? hit : undefined;
  };

  const pickOverlay = (): OverlayHit | null => {
    const group = getScenarioOverlayGroup();
    if (!group || !onSelectOverlayHit()) return null;
    const hit = visibleIntersection(group.children);
    let object: THREE.Object3D | null = hit?.object ?? null;
    while (object && !object.userData?.type) object = object.parent;
    return object?.userData?.type ? ({ type: object.userData.type, id: object.userData.id } as OverlayHit) : null;
  };

  const pickContextArea = (): string | null => {
    const group = getContextAreaGroup();
    if (!group || !onSelectContextArea()) return null;
    return visibleIntersection(group.children)?.object.userData.contextAreaId ?? null;
  };

  const pickMappedArea = (): string | null => {
    const group = getMappedAreaGroup();
    if (!group || !onSelectMappedArea()) return null;
    return visibleIntersection(group.children)?.object.userData.recordId ?? null;
  };

  const updateCursor = (): void => {
    hoverFrame = 0;
    if (isMeasureMode() || getPointPick().active) {
      domElement.style.cursor = 'crosshair';
      return;
    }
    if (pointerStart) {
      domElement.style.cursor = 'grabbing';
      return;
    }
    if (hoverPosition) setRay(hoverPosition);
    domElement.style.cursor =
      hoverPosition && (pickOverlay() || pickMappedArea() || pickContextArea()) ? 'pointer' : 'grab';
  };

  const scheduleCursor = (): void => {
    if (!hoverFrame) hoverFrame = requestAnimationFrame(updateCursor);
  };

  const onPointerDown = (event: PointerEvent): void => {
    onInterruptTransition();
    pointerStart = { x: event.clientX, y: event.clientY };
    dragged = false;
    domElement.style.cursor = isMeasureMode() ? 'crosshair' : 'grabbing';
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (
      pointerStart &&
      event.buttons &&
      Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 5
    ) {
      dragged = true;
    }
    hoverPosition = { clientX: event.clientX, clientY: event.clientY };
    if (event.pointerType !== 'touch') scheduleCursor();
  };

  const onPointerUp = (): void => {
    pointerStart = null;
    scheduleCursor();
  };

  const onPointerCancel = (): void => {
    pointerStart = null;
    dragged = true;
    hoverPosition = null;
    scheduleCursor();
  };

  const onPointerLeave = (): void => {
    hoverPosition = null;
    scheduleCursor();
  };

  const onWheel = (): void => onInterruptTransition();

  const onClick = (event: MouseEvent): void => {
    if (dragged || isFlyoverActive()) return;
    setRay(event);

    const pointPick = getPointPick();
    if (pointPick.active) {
      const hit = raycaster.intersectObjects(terrainMeshes, false)[0];
      const entry = hit ? meshEntries.get(hit.object) : undefined;
      if (!hit || !entry?.model.metadata) return;
      const sample = sampleModel(entry.model, entry.root.worldToLocal(hit.point.clone()));
      if (!sample) return;
      const geographic = projectedToWgs84(entry.model.metadata, sample.projected);
      if (geographic.latitude === undefined || geographic.longitude === undefined) return;
      const road = pickOverlay();
      pointPick.onPick?.(geographic.latitude, geographic.longitude, road?.type === 'road' ? road.id : undefined);
      return;
    }

    const contextId = !isMeasureMode() && pickContextArea();
    if (contextId) {
      onSelectContextArea()?.(contextId);
      return;
    }

    const overlayHit = pickOverlay();
    if (overlayHit && !isMeasureMode()) {
      onSelectOverlayHit()?.(overlayHit);
      return;
    }

    const mappedId = !isMeasureMode() && pickMappedArea();
    if (mappedId) {
      onSelectMappedArea()?.(mappedId);
      return;
    }

    const onPick = onPickGround();
    if (isMeasureMode() && onPick) {
      const hit = raycaster.intersectObjects(terrainMeshes, false)[0];
      const entry = hit ? meshEntries.get(hit.object) : undefined;
      if (!hit || !entry || !entry.model.metadata) return;
      const localPoint = entry.root.worldToLocal(hit.point.clone());
      const sample = sampleModel(entry.model, localPoint);
      if (!sample) return;
      onPick(
        {
          scene: { x: hit.point.x, y: hit.point.y, z: hit.point.z },
          projected: sample.projected,
          elevation: sample.elevation,
          row: sample.row,
          column: sample.column,
          interpolated: sample.interpolated
        },
        entry.model.metadata
      );
    }
  };

  // Capture before MapControls handles the gesture, so the first drag or
  // wheel tick immediately takes control from a camera transition.
  domElement.addEventListener('pointerdown', onPointerDown, true);
  domElement.addEventListener('wheel', onWheel, true);
  domElement.addEventListener('pointermove', onPointerMove);
  domElement.addEventListener('pointerup', onPointerUp);
  domElement.addEventListener('pointercancel', onPointerCancel);
  domElement.addEventListener('pointerleave', onPointerLeave);
  domElement.addEventListener('click', onClick);

  return {
    dispose() {
      cancelAnimationFrame(hoverFrame);
      domElement.removeEventListener('pointerdown', onPointerDown, true);
      domElement.removeEventListener('wheel', onWheel, true);
      domElement.removeEventListener('pointermove', onPointerMove);
      domElement.removeEventListener('pointerup', onPointerUp);
      domElement.removeEventListener('pointercancel', onPointerCancel);
      domElement.removeEventListener('pointerleave', onPointerLeave);
      domElement.removeEventListener('click', onClick);
    }
  };
}
