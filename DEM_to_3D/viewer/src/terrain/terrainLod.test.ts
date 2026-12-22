import {previewGeometry} from './terrainPreview';
import {validateMetadata} from './validation';
import terrain from '../../public/terrain/che_tao_v2_tex.terrain.json';
import {describe,expect,it} from 'vitest';
import * as THREE from 'three';
import {buildTerrainTiles} from './terrainLodGrid';
import {createTileRenderer,terrainLevel} from './terrainLod';

function surface(hole = false) {
  const columns = 65, rows = 33;
  const positions = new Float32Array(columns*rows*3), faces: number[] = [];
  for (let z=0; z<rows; z++) for (let x=0; x<columns; x++) {
    const i = z*columns+x;
    positions.set([x,Math.sin(z),z],i*3);
    if (x === columns-1 || z === rows-1 || (hole && x===10 && z===10)) continue;
    faces.push(i,i+columns,i+1,i+1,i+columns,i+columns+1);
  }
  return {positions,indices:new Uint32Array(faces),columns,rows,dx:1,dz:1};
}

describe('terrain render levels', () => {
  it('skips preview blocks containing holes, including unsampled interior points', () => {
    const meta = validateMetadata(terrain);
    const metadata = {...meta,grid:{...meta.grid,shape:[3,130] as [number,number]}};
    const grid = new Float32Array(390).fill(1000);
    grid[131] = NaN;
    const geometry = previewGeometry({metadata,grid});
    expect(geometry.index!.count).toBe(64*6);
    expect(geometry.getAttribute('position').count).toBe(132);
    geometry.dispose();
  });
  it('retains the native border and NoData footprint at every stride', () => {
    const grid = surface(true);
    const tiles = buildTerrainTiles(grid)!;
    expect(tiles).toHaveLength(2);
    for (const tile of tiles) for (const indices of tile.levels) {
      const edge = new Set<number>();
      let area = 0;
      for (let i=0; i<indices.length; i+=3) {
        const [a,b,c] = indices.subarray(i,i+3);
        for (const j of [a,b,c]) if (j%65 === 32) edge.add(j);
        const x = (n:number) => n%65, z = (n:number) => Math.floor(n/65);
        const twice = (z(b)-z(a))*(x(c)-x(a))-(x(b)-x(a))*(z(c)-z(a));
        if (twice <= 0) throw Error('inverted or degenerate face');
        area += twice/2;
      }
      expect(area).toBe(tile === tiles[0] ? 1023 : 1024);
      expect(edge.size).toBe(33);
      expect(indices.length).toBeLessThanOrEqual(tile.levels[0].length);
    }
    expect(tiles[0].levels[3].length).toBeLessThan(tiles[0].levels[0].length/4);
  });
  it('falls back for irregular vertices, duplicate faces and inconsistent winding', () => {
    const grid = surface();
    grid.positions[0] += .1;
    expect(buildTerrainTiles(grid)).toBeNull();
    const duplicate = surface();
    duplicate.indices.copyWithin(3,0,3);
    expect(buildTerrainTiles(duplicate)).toBeNull();
    const flipped = surface();
    flipped.indices.subarray(0,3).reverse();
    expect(buildTerrainTiles(flipped)).toBeNull();
  });
  it('culls out-of-view tiles and restores native detail without altering source indices', () => {
    const grid = surface();
    const geometry = new THREE.BufferGeometry().setIndex(new THREE.BufferAttribute(grid.indices,1));
    geometry.setAttribute('position',new THREE.BufferAttribute(grid.positions,3));
    const mesh = new THREE.Mesh(geometry);
    const lod = createTileRenderer(mesh,buildTerrainTiles(grid)!,1);
    const camera = new THREE.PerspectiveCamera(55,1,.1,1000);
    camera.position.set(32,180,32);
    camera.lookAt(32,0,16); camera.updateMatrixWorld();
    lod.update(camera,600,true);
    const view = lod.view(geometry);
    expect(view.drawRange.count).toBeGreaterThan(0);
    expect(view.drawRange.count).toBeLessThan(grid.indices.length/4);
    lod.update(camera,600,false);
    expect(lod.view(geometry).drawRange.count).toBe(grid.indices.length);
    camera.lookAt(32,300,32); camera.updateMatrixWorld();
    lod.update(camera,600,false);
    expect(lod.view(geometry).drawRange.count).toBe(0);
    lod.dispose();
    expect(geometry.index!.array).toEqual(surface().indices);
    expect(geometry.drawRange.count).toBe(Infinity);
    expect(terrainLevel(.3,false)).toBe(3);
    expect(terrainLevel(2,false)).toBe(0);
    expect(terrainLevel(2,true)).toBe(3);
  });
});
