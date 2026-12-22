import * as THREE from 'three';
import type { TerrainData } from '../types/terrain';
import {pixelToProjected, projectedToScene} from './coordinate';

/** A non-interactive preview from the loaded DEM, while textured GLBs download.
 * Skip the entire coarse cell if any underlying sample is absent. */
export function previewGeometry({metadata,grid}: Pick<TerrainData,'metadata'|'grid'>) {
  const [rows,cols] = metadata.grid.shape;
  const step = Math.max(1,Math.ceil(Math.max(rows,cols)/128));
  const positions: number[] = [], indices: number[] = [];
  const width = Math.ceil((cols-1)/step)+1;
  for (let row=0; row<rows-1+step; row+=step) {
    const y = Math.min(row,rows-1);
    for (let col=0; col<cols-1+step; col+=step) {
      const x = Math.min(col,cols-1), h = grid[y*cols+x];
      const p = projectedToScene(metadata,pixelToProjected(metadata,x,y),Number.isFinite(h)?h:metadata.elevation.base_elevation);
      const i = positions.length/3;
      positions.push(p.x,p.y,p.z);
      if (!row || !col) continue;
      let valid = true;
      for (let r=row-step; valid && r<=y; r++) for (let c=col-step; c<=x; c++) {
        if (!Number.isFinite(grid[r*cols+c])) { valid=false; break; }
      }
      if (valid) indices.push(i-width-1,i-1,i-width,i-width,i-1,i);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export function showTerrainPreview(renderer: THREE.WebGLRenderer, host: HTMLElement, data: TerrainData) {
  const geometry = previewGeometry(data);
  const material = new THREE.MeshLambertMaterial({color:0x8ba38e,side:THREE.DoubleSide});
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(45,1,1,1e6);
  scene.background = new THREE.Color(0xe6e8df);
  const light = new THREE.DirectionalLight(0xffffff,2);
  light.position.set(-1,1,.5);
  scene.add(new THREE.Mesh(geometry,material),light,new THREE.AmbientLight(0xffffff,1.4));
  geometry.computeBoundingSphere();
  const {center,radius} = geometry.boundingSphere!;
  const draw = () => {
    const w = host.clientWidth,h = host.clientHeight;
    if (!w || !h || !radius) return;
    renderer.setSize(w,h,false);
    camera.aspect = w/h;
    camera.position.set(.6,.85,.65).normalize().multiplyScalar(radius*2.7/Math.min(1,w/h)).add(center);
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    renderer.render(scene,camera);
  };
  const observer = new ResizeObserver(draw);
  observer.observe(host);
  draw();
  return () => {observer.disconnect();geometry.dispose();material.dispose();};
}
