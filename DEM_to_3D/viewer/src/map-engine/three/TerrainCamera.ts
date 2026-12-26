import * as THREE from 'three';
import type { MapControls as ThreeMapControls } from 'three/examples/jsm/controls/MapControls.js';
import { cameraPoseBesideDock, frameCameraPoints } from '../../terrain/cameraFraming';
import { projectedToScene, sceneToProjected } from '../../terrain/coordinate';
import { bilinearElevation } from '../../terrain/elevationGrid';
import { viewFootprint } from '../../terrain/viewFootprint';
import { withMinimumExtent, type ViewControls } from '../core';
import type { ModelEntry } from './TerrainResources';

export type CameraTransition = {
  fromPosition: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toPosition: THREE.Vector3;
  toTarget: THREE.Vector3;
  startedAt: number;
  duration: number;
  mode: '3d' | '2d';
};

export function applyModeConstraints(
  controls: Pick<ThreeMapControls, 'minPolarAngle' | 'maxPolarAngle' | 'enableRotate'>,
  mode: '3d' | '2d'
): void {
  controls.minPolarAngle = mode === '2d' ? 0 : 0.12;
  controls.maxPolarAngle = mode === '2d' ? 0.05 : Math.PI / 2.35;
  controls.enableRotate = mode === '3d';
}

export function computeInitialCameraPose(
  center: THREE.Vector3,
  size: THREE.Vector3,
  aspect: number,
  fovDeg: number,
  mode: '3d' | '2d'
): {
  position: THREE.Vector3;
  distance: number;
  near: number;
  far: number;
  minDistance: number;
  maxDistance: number;
  maxTargetRadius: number;
} {
  const maxDimension = Math.max(size.x, size.y, size.z, 1);
  const direction =
    mode === '2d' ? new THREE.Vector3(0, 1, 0.0001).normalize() : new THREE.Vector3(0.6, 0.85, 0.65).normalize();
  const upAxis = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(upAxis, direction).normalize();
  const up = new THREE.Vector3().crossVectors(direction, right).normalize();
  const tanV = Math.tan(THREE.MathUtils.degToRad(fovDeg / 2));
  const tanH = tanV * Math.max(aspect, 0.1);
  let distance = 1;
  for (const x of [-size.x / 2, size.x / 2])
    for (const y of [-size.y / 2, size.y / 2])
      for (const z of [-size.z / 2, size.z / 2]) {
        const corner = new THREE.Vector3(x, y, z);
        distance = Math.max(
          distance,
          corner.dot(direction) + Math.max(Math.abs(corner.dot(right)) / tanH, Math.abs(corner.dot(up)) / tanV)
        );
      }
  distance *= 1.12;
  return {
    position: center.clone().addScaledVector(direction, distance),
    distance,
    near: Math.max(distance / 10_000, 0.01),
    far: Math.max(distance * 25, 1000),
    minDistance: Math.max(maxDimension * 0.008, size.y * 0.12),
    maxDistance: Math.max(distance * 2.2, maxDimension * 2.5),
    maxTargetRadius: Math.max(Math.hypot(size.x, size.z) * 0.75, 1)
  };
}

export function computeTerrainBounds(
  entries: readonly ModelEntry[],
  overviewPoints: ReadonlyArray<{ x: number; y: number }>
): { bounds: THREE.Box3; center: THREE.Vector3; size: THREE.Vector3; maxDimension: number } {
  const bounds = new THREE.Box3();
  entries.forEach((entry) => bounds.expandByObject(entry.group));
  const incidentBounds = new THREE.Box3();
  if (overviewPoints.length) {
    for (const point of overviewPoints) {
      for (const entry of entries) {
        if (!entry.model.metadata || !entry.model.grid) continue;
        const elevation = bilinearElevation(entry.model.grid, entry.model.metadata, point.x, point.y).elevation;
        if (elevation === undefined) continue;
        const p = projectedToScene(entry.model.metadata, point, elevation);
        incidentBounds.expandByPoint(entry.group.localToWorld(new THREE.Vector3(p.x, p.y, p.z)));
        break;
      }
    }
  }
  if (!incidentBounds.isEmpty()) {
    bounds.copy(
      incidentBounds.expandByScalar(Math.max(incidentBounds.getSize(new THREE.Vector3()).length() * 0.035, 1))
    );
  }
  const center = bounds.isEmpty() ? new THREE.Vector3() : bounds.getCenter(new THREE.Vector3());
  const size = bounds.isEmpty() ? new THREE.Vector3(1, 1, 1) : bounds.getSize(new THREE.Vector3());
  const maxDimension = Math.max(size.x, size.y, size.z, 1);
  return { bounds, center, size, maxDimension };
}

export interface TerrainCameraController {
  readonly maxDimension: number;
  hasTransition(): boolean;
  setInitialCamera(mode: '3d' | '2d', smooth?: boolean): void;
  interruptTransition(): void;
  finishTransitionImmediately(): void;
  stopOrbit(): void;
  moveCamera(position: THREE.Vector3, target: THREE.Vector3, duration?: number): void;
  framePose(
    points: Array<{ x: number; y: number }>,
    inset?: { right?: number; bottom?: number }
  ): { position: THREE.Vector3; target: THREE.Vector3 } | null;
  step(time: number, delta: number): boolean;
  publishView(): void;
  createViewControls(options: { onRetryBasemap: () => void }): ViewControls;
}

export function createTerrainCamera({
  camera,
  controls,
  host,
  entries,
  overviewPoints,
  reducedMotion,
  getMapMode,
  isMeasureMode,
  onOrbitChange,
  onMarkLayoutDirty,
  onInvalidate,
  projectedWorld
}: {
  camera: THREE.PerspectiveCamera;
  controls: ThreeMapControls;
  host: HTMLElement;
  entries: readonly ModelEntry[];
  overviewPoints: ReadonlyArray<{ x: number; y: number }>;
  reducedMotion: MediaQueryList;
  getMapMode: () => '3d' | '2d';
  isMeasureMode: () => boolean;
  onOrbitChange: (enabled: boolean) => void;
  onMarkLayoutDirty: () => void;
  onInvalidate: () => void;
  projectedWorld: (point: { x: number; y: number }) => THREE.Vector3 | null;
}): TerrainCameraController {
  const { center, size, maxDimension } = computeTerrainBounds(entries, overviewPoints);
  let cameraTransition: CameraTransition | null = null;
  let visibleArea: Array<{ x: number; y: number }> = [];
  const viewListeners = new Set<() => void>();

  const stopOrbit = () => {
    if (controls.autoRotate) {
      controls.autoRotate = false;
      onOrbitChange(false);
    }
  };

  const setInitialCamera = (mode: '3d' | '2d', smooth = false): void => {
    stopOrbit();
    const pose = computeInitialCameraPose(center, size, camera.aspect, camera.fov, mode);
    controls.cursor.copy(center);
    controls.maxTargetRadius = pose.maxTargetRadius;
    camera.near = pose.near;
    camera.far = pose.far;
    controls.minDistance = pose.minDistance;
    controls.maxDistance = pose.maxDistance;
    camera.updateProjectionMatrix();
    if (smooth && !reducedMotion.matches && camera.position.distanceTo(pose.position) > 1) {
      controls.enableDamping = false;
      controls.update();
      controls.minPolarAngle = 0;
      controls.maxPolarAngle = Math.PI / 2.35;
      controls.enableRotate = true;
      cameraTransition = {
        fromPosition: camera.position.clone(),
        fromTarget: controls.target.clone(),
        toPosition: pose.position,
        toTarget: center.clone(),
        startedAt: performance.now(),
        duration: 540,
        mode
      };
    } else {
      cameraTransition = null;
      camera.position.copy(pose.position);
      controls.target.copy(center);
      applyModeConstraints(controls, mode);
      controls.enableDamping = true;
      controls.update();
    }
    onMarkLayoutDirty();
    onInvalidate();
  };

  const interruptTransition = (): void => {
    stopOrbit();
    if (!cameraTransition) return;
    const mode = cameraTransition.mode;
    cameraTransition = null;
    applyModeConstraints(controls, mode);
    controls.enableDamping = true;
    controls.enabled = !isMeasureMode();
    controls.update();
    onMarkLayoutDirty();
  };

  const finishTransitionImmediately = (): void => {
    if (!cameraTransition) return;
    camera.position.copy(cameraTransition.toPosition);
    controls.target.copy(cameraTransition.toTarget);
    interruptTransition();
  };

  const moveCamera = (position: THREE.Vector3, target: THREE.Vector3, duration = 480): void => {
    interruptTransition();
    if (reducedMotion.matches) {
      camera.position.copy(position);
      controls.target.copy(target);
      controls.update();
    } else {
      controls.enableDamping = false;
      controls.update();
      cameraTransition = {
        fromPosition: camera.position.clone(),
        fromTarget: controls.target.clone(),
        toPosition: position,
        toTarget: target,
        startedAt: performance.now(),
        duration,
        mode: getMapMode()
      };
    }
    onMarkLayoutDirty();
    onInvalidate();
  };

  const framePose = (points: Array<{ x: number; y: number }>, inset?: { right?: number; bottom?: number }) => {
    const worldPoints = withMinimumExtent(points)
      .map(projectedWorld)
      .filter((point): point is THREE.Vector3 => point !== null);
    return frameCameraPoints(camera, controls.target, worldPoints, {
      width: host.clientWidth,
      height: host.clientHeight,
      right: inset?.right ?? 0,
      bottom: inset?.bottom ?? 0,
      minDistance: controls.minDistance,
      maxDistance: controls.maxDistance
    });
  };

  const publishView = () => {
    const primary = entries.find((entry) => entry.model.metadata);
    if (!primary?.model.metadata) return;
    visibleArea = viewFootprint(camera, controls.target).map(
      (point) => sceneToProjected(primary.model.metadata!, primary.group.worldToLocal(point)).projected
    );
    viewListeners.forEach((listener) => listener());
  };

  const step = (time: number, delta: number): boolean => {
    if (isMeasureMode()) stopOrbit();
    controls.enabled = !isMeasureMode() && !cameraTransition;
    if (cameraTransition) {
      const transition = cameraTransition;
      const progress = Math.min((time - transition.startedAt) / transition.duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      camera.position.lerpVectors(transition.fromPosition, transition.toPosition, eased);
      controls.target.lerpVectors(transition.fromTarget, transition.toTarget, eased);
      onMarkLayoutDirty();
      if (progress === 1) {
        cameraTransition = null;
        applyModeConstraints(controls, transition.mode);
        controls.enableDamping = true;
        controls.enabled = !isMeasureMode();
      }
    }
    return controls.update(delta);
  };

  const createViewControls = ({ onRetryBasemap }: { onRetryBasemap: () => void }): ViewControls => ({
    getVisibleArea: () => visibleArea,
    subscribeView: (listener) => {
      viewListeners.add(listener);
      return () => {
        viewListeners.delete(listener);
      };
    },
    setOrbit: (enabled) => {
      interruptTransition();
      controls.autoRotate = enabled && !reducedMotion.matches && !isMeasureMode();
      onOrbitChange(controls.autoRotate);
      onInvalidate();
    },
    zoomIn: () => {
      interruptTransition();
      const offset = camera.position.clone().sub(controls.target);
      offset.multiplyScalar(0.8);
      moveCamera(controls.target.clone().add(offset), controls.target.clone(), 260);
    },
    zoomOut: () => {
      interruptTransition();
      const offset = camera.position.clone().sub(controls.target);
      offset.multiplyScalar(1.25);
      moveCamera(controls.target.clone().add(offset), controls.target.clone(), 260);
    },
    resetView: () => setInitialCamera(getMapMode(), true),
    retryBasemap: onRetryBasemap,
    panProjected: (point, inset) => {
      const target = projectedWorld(point);
      if (!target) return;
      const position = camera.position.clone().add(target.clone().sub(controls.target));
      const pose = cameraPoseBesideDock(camera, position, target, inset?.right ?? 0, host.clientWidth);
      moveCamera(pose.position, pose.target);
    },
    focusProjected: (point, inset) => {
      const target = projectedWorld(point);
      if (!target) return;
      const nearby = withMinimumExtent([point])
        .map(projectedWorld)
        .filter((item): item is THREE.Vector3 => item !== null);
      const framed =
        nearby.length > 1
          ? frameCameraPoints(camera, controls.target, nearby, {
              width: host.clientWidth,
              height: host.clientHeight,
              right: inset?.right ?? 0,
              minDistance: controls.minDistance,
              maxDistance: controls.maxDistance
            })
          : null;
      if (framed) {
        moveCamera(framed.position, framed.target);
        return;
      }
      const position = camera.position.clone().add(target.clone().sub(controls.target));
      const pose = cameraPoseBesideDock(camera, position, target, inset?.right ?? 0, host.clientWidth);
      moveCamera(pose.position, pose.target);
    },
    frameProjected: (points, inset) => {
      const pose = framePose(points, inset);
      if (pose) moveCamera(pose.position, pose.target, 560);
    }
  });

  return {
    maxDimension,
    hasTransition: () => cameraTransition !== null,
    setInitialCamera,
    interruptTransition,
    finishTransitionImmediately,
    stopOrbit,
    moveCamera,
    framePose,
    step,
    publishView,
    createViewControls
  };
}
