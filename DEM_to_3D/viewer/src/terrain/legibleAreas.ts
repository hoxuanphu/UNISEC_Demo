import * as THREE from 'three';
import { LEGIBLE_AREA_PX } from '../features/landslides/legibleAreas';

const centre = new THREE.Vector3();

/** The 3D counterpart of keepAreasLegible: an extent too small to read from here is left out. */
export function hideIllegibleAreas(
  group: THREE.Object3D,
  camera: THREE.PerspectiveCamera,
  viewHeight: number,
  selectedId: string | null | undefined
): void {
  const areas = new Map<string, { objects: THREE.Object3D[]; size: number }>();
  const pixels = viewHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
  group.traverse((object) => {
    const id =
      object.userData.contextAreaId ??
      (object.parent?.name === 'mapped-landslide-areas' ? object.userData.recordId : undefined);
    const geometry = (object as THREE.Mesh).geometry;
    if (!id || !geometry || object.userData.urgent) return;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const sphere = geometry.boundingSphere;
    if (!sphere) return;
    const distance = centre.copy(sphere.center).applyMatrix4(object.matrixWorld).distanceTo(camera.position);
    const area = areas.get(id) ?? { objects: [], size: 0 };
    area.objects.push(object);
    area.size = Math.max(area.size, (2 * sphere.radius * pixels) / Math.max(distance, 1));
    areas.set(id, area);
  });
  for (const [id, { objects, size }] of areas)
    for (const object of objects) object.visible = id === selectedId || size >= LEGIBLE_AREA_PX;
}
