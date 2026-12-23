import { terrainReferenceRoads } from '../../terrain/terrainReferenceRoads';
import { describe, expect, it } from 'vitest';
import proj4 from 'proj4';
import * as THREE from 'three';
import type { TerrainMetadata } from '../../types/terrain';
import type { RoadSegment } from '../../types/dear';
import { createLandslideArea, landslideAreaKey, newLandslideArea } from '../../domain/landslides/landslideAreas';
import { disposeTerrainAreas, terrainLandslideAreas } from './terrainAreas';

const metadata = {
  crs: { authority: 'EPSG', code: 3857 },
  grid: { shape: [21, 21] },
  grid_transform: { a: 20, b: 0, c: -10, d: 0, e: 20, f: -10 },
  world_origin: { x: 0, y: 0 },
  elevation: { base_elevation: 0, exaggeration: 1 }
} as TerrainMetadata;
const ring = (points: number[][]) => points.map((p) => proj4('EPSG:3857', 'EPSG:4326', p));
const outer = [
  [40, 40],
  [360, 40],
  [360, 360],
  [40, 360],
  [40, 40]
];
const area = () =>
  createLandslideArea({ type: 'Polygon', coordinates: [ring(outer)] }, 'potential', 'Slope A', 'network-a');
const render = (
  record = area(),
  grid = new Float32Array(441).fill(50),
  roads: RoadSegment[] = [],
  network = 'network-a'
) => terrainLandslideAreas([record], metadata, grid, roads, record.id, { width: 800, height: 600 }, network);
const meshes = (group: THREE.Group) =>
  group.children.filter((c): c is THREE.Mesh<THREE.BufferGeometry> => c.type === 'Mesh');

describe('landslide extent terrain display', () => {
  it('uses the chosen fill opacity in 3D and keeps complete outlines at zero fill', () => {
    const record = area();
    const groups = [undefined, 0, 0.64].map((opacity) =>
      terrainLandslideAreas(
        [record],
        metadata,
        new Float32Array(441).fill(50),
        [],
        record.id,
        { width: 800, height: 600 },
        'network-a',
        opacity
      )
    );
    groups.forEach((group, i) => {
      const material = meshes(group)[0].material as THREE.MeshBasicMaterial;
      expect(material.opacity).toBe([0.22, 0, 0.64][i]);
      const lines = group.children.filter((c) => c.type === 'Line2');
      expect(lines.length).toBeGreaterThan(0);
      expect(
        lines.every(
          (line) => (line as THREE.Mesh).material && ((line as THREE.Mesh).material as THREE.Material).opacity > 0
        )
      ).toBe(true);
      expect(group.children.length).toBe(groups[0].children.length);
    });
    groups.forEach(disposeTerrainAreas);
  });
  it('leaves a missing DEM empty instead of inventing an elevation', () => {
    const group = render(area(), new Float32Array(441).fill(NaN));
    expect(group.children).toHaveLength(0);
    disposeTerrainAreas(group);
  });
  it('retains polygon holes and drapes using the actual terrain CRS', () => {
    const record = area();
    record.feature.geometry = {
      type: 'Polygon',
      coordinates: [
        ring(outer),
        ring([
          [160, 160],
          [160, 240],
          [240, 240],
          [240, 160],
          [160, 160]
        ])
      ]
    };
    const group = render(record);
    expect(meshes(group)).toHaveLength(1);
    const positions = meshes(group)[0].geometry.getAttribute('position');
    for (let i = 0; i < positions.count; i += 3) {
      const x = (positions.getX(i) + positions.getX(i + 1) + positions.getX(i + 2)) / 3;
      const y = -(positions.getZ(i) + positions.getZ(i + 1) + positions.getZ(i + 2)) / 3;
      expect(x > 160.01 && x < 239.99 && y > 160.01 && y < 239.99).toBe(false);
      expect(positions.getY(i)).toBeCloseTo(53);
    }
    disposeTerrainAreas(group);
  });
  it('does not highlight a matching road ID from a different network', () => {
    const record = area();
    record.feature.properties[landslideAreaKey] = {
      ...newLandslideArea('potential', 'network-a'),
      roadLinks: [{ roadId: 'E1', relation: 'threatens' }]
    };
    const roads = [
      {
        id: 'E1',
        points: [
          { x: 50, y: 50 },
          { x: 100, y: 100 }
        ]
      }
    ] as RoadSegment[];
    const matched = render(record, undefined, roads),
      stale = render(record, undefined, roads, 'network-b');
    expect(matched.children.length).toBe(stale.children.length + 1);
    disposeTerrainAreas(matched);
    disposeTerrainAreas(stale);
  });
});

it('drapes reference roads without filling missing analysis elevations', () => {
  const record = area();
  record.feature = {
    type: 'Feature',
    properties: { referenceKind: 'road-corridor' },
    geometry: {
      type: 'LineString',
      coordinates: ring([
        [40, 40],
        [360, 40]
      ])
    }
  };
  const grid = new Float32Array(441).fill(NaN),
    surfaces = [{ model: { metadata, grid }, group: new THREE.Group() }],
    resolution = { width: 800, height: 600 };
  const missing = terrainReferenceRoads([record], surfaces, record.id, resolution);
  expect(missing.children).toHaveLength(0);
  const context = terrainReferenceRoads(
    [record],
    surfaces,
    record.id,
    resolution,
    (x, y) => new THREE.Vector3(x, 50, -y)
  );
  expect(context.children).toHaveLength(2);
  expect(grid.every(Number.isNaN)).toBe(true);
  expect(record.feature.geometry.coordinates).toEqual(
    ring([
      [40, 40],
      [360, 40]
    ])
  );
  disposeTerrainAreas(missing);
  disposeTerrainAreas(context);
});
