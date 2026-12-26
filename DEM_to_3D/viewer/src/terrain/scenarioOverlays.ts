import { hazardLayerVisible } from '../features/map/visibleMapRecords';
import * as THREE from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { surfaceLineGeometry, stabiliseSurfaceLine } from './surfaceLine';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { Community, AnalysisArea, Hazard, RoadSegment, ScenarioRoute } from '../types/dear';
import type { TerrainMetadata } from '../types/terrain';
import { projectedToScene } from './coordinate';
import { guidedRouteStyle, roadColors, roadStroke, roadSurfaceOffsetM } from './roadStyle';
import { terrainDrapePoints, terrainSurfaceElevation } from './terrainSurface';
import { routeRoadDisplay } from './routeRoadDisplay';
import { duplicateRoadIds } from '../features/map/duplicateRoads';
import { setDrawingLayer, mapLayerOrder } from '../features/map/mapLayerOrder';
import { defaultLayerAppearance, showRoad, type LayerAppearance } from '../features/map/layerAppearance';

import { contextRoadStyle } from '../features/map/contextRoadStyle';
import { roadCondition } from '../domain/roads/roadConditions';

type ScenarioOverlayOptions = {
  surfaceFrames?: TerrainMetadata[];
  metadata: TerrainMetadata;
  grid: Float32Array;
  /** Absolute elevation from every loaded DEM; the primary grid alone misses context terrain. */
  elevationAt?: (x: number, y: number) => number | undefined;
  communities: Community[];
  hazards: Hazard[];
  roads: RoadSegment[];
  contextRoads?: RoadSegment[];
  aoi?: AnalysisArea;
  selectedRoute: ScenarioRoute | null;
  selectedCommunityId: string | null;
  selectedObjectId: string | null;
  layers: Record<string, boolean>;
  appearance?: LayerAppearance;
  screenMarkers?: boolean;
  resolution?: { width: number; height: number };
};

function surfaceElevation(grid: Float32Array, metadata: TerrainMetadata, x: number, y: number): number | undefined {
  return terrainSurfaceElevation(grid, metadata, x, y);
}

function interpolateSegmentPoints(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  intervalM: number = 40
): Array<{ x: number; y: number }> {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const dist = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(dist / intervalM));
  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    points.push({ x: p1.x + dx * t, y: p1.y + dy * t });
  }
  return points;
}

export function buildScenarioOverlays(options: ScenarioOverlayOptions): THREE.Group {
  const { metadata, grid, communities, hazards, roads, selectedRoute, selectedCommunityId, selectedObjectId, layers } =
    options;
  const getSurfaceElevation = (_grid: Float32Array, _metadata: TerrainMetadata, x: number, y: number) =>
    options.elevationAt ? options.elevationAt(x, y) : surfaceElevation(grid, metadata, x, y);

  const rootGroup = new THREE.Group();
  rootGroup.name = 'dear-scenario-overlays';
  const interval = Math.max(
    5,
    Math.min(
      40,
      Math.hypot(metadata.grid_transform.a, metadata.grid_transform.d) / 2,
      Math.hypot(metadata.grid_transform.b, metadata.grid_transform.e) / 2
    )
  );
  const drapedRuns = (points: Array<{ x: number; y: number }>, offset: number): number[][] => {
    const runs: number[][] = [];
    let positions: number[] = [];
    const flush = () => {
      if (positions.length >= 6) runs.push(positions);
      positions = [];
    };
    for (const point of points) {
      const elevation = getSurfaceElevation(grid, metadata, point.x, point.y);
      if (elevation === undefined) {
        flush();
        continue;
      }
      const scene = projectedToScene(metadata, point, elevation + offset);
      positions.push(scene.x, scene.y, scene.z);
    }
    flush();
    return runs;
  };

  if (options.aoi && layers.aoi) {
    const points: Array<{ x: number; y: number }> = [];
    for (let i = 1; i < options.aoi.points.length; i++) {
      const dense = interpolateSegmentPoints(options.aoi.points[i - 1], options.aoi.points[i], interval);
      if (i > 1) dense.shift();
      points.push(...dense);
    }
    const runs = drapedRuns(points, 5);
    const selected = selectedObjectId === `aoi:${options.aoi.id}`;
    for (const positions of runs) {
      const geometry = surfaceLineGeometry(positions);
      const material = stabiliseSurfaceLine(
        new LineMaterial({
          color: selected ? 0x167b66 : 0x85aa9d,
          linewidth: selected ? 2 : 1.5,
          dashed: true,
          dashSize: 120,
          gapSize: 100,
          depthTest: true,
          transparent: true,
          opacity: selected ? 0.9 : 0.6
        })
      );
      material.resolution.set(options.resolution?.width ?? 1440, options.resolution?.height ?? 900);
      const outline = new Line2(geometry, material);
      outline.computeLineDistances();
      setDrawingLayer(outline, 'boundary');
      outline.userData = { ...outline.userData, type: 'aoi', id: options.aoi.id };
      rootGroup.add(outline);
    }
  }

  // 1. Roads Layer
  if (layers.roads || (layers.route && selectedRoute)) {
    const roadGroup = new THREE.Group();
    roadGroup.name = 'scenario-roads';

    const contextIds = new Set(options.contextRoads?.map((road) => road.id));
    const duplicates = duplicateRoadIds(
      roads.filter(
        (road) =>
          layers.roads && showRoad(roadCondition(road), false, (options.appearance ?? defaultLayerAppearance).roads)
      ),
      options.contextRoads ?? []
    );
    routeRoadDisplay([...roads, ...(options.contextRoads ?? [])], selectedRoute, Boolean(layers.route)).forEach(
      ({ road, sourceId, routeSelected }) => {
        if (contextIds.has(sourceId) && layers.localRoads === false && !routeSelected) return;
        if (road.points.length < 2) return;

        const densePoints = terrainDrapePoints(road.points, options.surfaceFrames ?? [metadata]);

        const isRoadSelected = selectedObjectId === `road:${sourceId}`;
        const isPartOfSelectedRoute = routeSelected;
        const routeVisible = Boolean(isPartOfSelectedRoute && layers.route);
        if (!layers.roads && !routeVisible) return;
        if (duplicates.has(road.id) && !routeVisible && !isRoadSelected) return;
        const appearance = options.appearance ?? defaultLayerAppearance;
        const condition = roadCondition(road);
        const hasWarning = !!layers.status && condition !== 'open';
        if (!showRoad(condition, Boolean(routeVisible || isRoadSelected), appearance.roads)) return;

        const runs = drapedRuns(densePoints, roadSurfaceOffsetM);
        const isBackgroundContext = contextIds.has(sourceId) && !routeVisible && !hasWarning;
        const geometries = runs.map((positions) => surfaceLineGeometry(positions, isBackgroundContext ? 0.6 : 0.4));

        let lineColor: THREE.ColorRepresentation = routeVisible
          ? roadColors.selected
          : options.appearance?.roadPalette === 'schematic'
            ? '#58c477'
            : layers.imagery
              ? roadColors.networkImagery
              : roadColors.networkTerrain;
        // Route selection must preserve the warning on blocked or uncertain segments.
        if (hasWarning) lineColor = condition === 'blocked' ? roadColors.blocked : roadColors.uncertain;
        const guided = routeVisible && road.status !== 'blocked';
        if (guided) lineColor = guidedRouteStyle(hasWarning).line;
        const lineWidth = guided
          ? 5
          : hasWarning
            ? condition === 'blocked'
              ? roadStroke.blocked
              : roadStroke.caution
            : routeVisible || isRoadSelected
              ? roadStroke.emphasis
              : roadStroke.normal;
        const context =
          contextIds.has(sourceId) && !routeVisible
            ? contextRoadStyle(road, 14, !!layers.imagery, !!layers.status, isRoadSelected, appearance.networkOpacity)
            : null;
        const addLine = (color: THREE.ColorRepresentation, width: number, casing: boolean): void => {
          for (const geometry of geometries) {
            const opacity = routeVisible || isRoadSelected || hasWarning ? 1 : appearance.networkOpacity;
            const material = stabiliseSurfaceLine(
              new LineMaterial({
                color: context ? (casing ? context.casing : context.color) : color,
                linewidth: context ? (casing ? context.casingWidth : context.weight) : width,
                depthTest: true,
                depthWrite: false,
                transparent: true,
                opacity: context ? context.opacity * (casing ? 0.7 : 1) : opacity,
                dashed: !casing && !guided && (context ? context.dashed : hasWarning && condition !== 'blocked'),
                dashSize: 100,
                gapSize: 70
              })
            );
            material.resolution.set(options.resolution?.width ?? 1440, options.resolution?.height ?? 900);
            if (hasWarning && !casing) {
              const materials: LineMaterial[] = (rootGroup.userData.warningMaterials ??= []);
              materials.push(material);
            }
            const line = new Line2(geometry, material);
            if (material.dashed) line.computeLineDistances();
            const order = hasWarning
              ? mapLayerOrder.roadStatus
              : routeVisible || isRoadSelected
                ? mapLayerOrder.route
                : mapLayerOrder.roads;
            line.renderOrder = order * 2 + (casing ? 0 : 0.2);
            if (!hasWarning && !routeVisible && !isRoadSelected) setDrawingLayer(line, 'roads', casing ? 0 : 0.2);
            line.userData = {
              ...line.userData,
              type: 'road',
              id: sourceId,
              segmentId: road.id,
              casing,
              context: contextIds.has(sourceId)
            };
            roadGroup.add(line);
          }
        };
        // A route-colored casing under warning dashes looks like two overlapping routes.
        addLine(
          guided
            ? guidedRouteStyle(hasWarning).rim
            : hasWarning && condition === 'blocked'
              ? roadColors.neutralCasing
              : isRoadSelected
                ? roadColors.inspectedCasing
                : routeVisible && !hasWarning
                  ? roadColors.selectedCasing
                  : roadColors.neutralCasing,
          guided
            ? guidedRouteStyle(hasWarning).rimWidth
            : lineWidth + (isRoadSelected ? roadStroke.inspectedCasing : roadStroke.casing),
          true
        );
        addLine(lineColor, lineWidth, false);
      }
    );

    if (layers.route && (selectedRoute?.status !== 'blocked' || selectedRoute.committed)) {
      for (const { path } of selectedRoute?.approaches ?? []) {
        if (!path) continue;
        const runs = drapedRuns(
          terrainDrapePoints(path.points, options.surfaceFrames ?? [metadata]),
          roadSurfaceOffsetM
        );
        for (const positions of runs) {
          const geometry = surfaceLineGeometry(positions);
          for (const rim of [true, false]) {
            const material = stabiliseSurfaceLine(
              new LineMaterial({
                color: rim ? roadColors.footRim : roadColors.foot,
                linewidth: rim ? 8 : 5,
                depthTest: true,
                depthWrite: false,
                transparent: true
              })
            );
            material.resolution.set(options.resolution?.width ?? 1440, options.resolution?.height ?? 900);
            const line = new Line2(geometry, material);
            line.name = rim ? 'household-foot-rim' : 'household-foot-path';
            line.renderOrder = mapLayerOrder.route * 2 + (rim ? 0.3 : 0.4);
            line.raycast = () => {};
            if (!rim) (rootGroup.userData.approachMaterials ??= []).push(material);
            roadGroup.add(line);
          }
        }
      }
    }
    rootGroup.add(roadGroup);
  }

  // 2. Communities Layer
  if (layers.communities && !options.screenMarkers) {
    const commGroup = new THREE.Group();
    commGroup.name = 'scenario-communities';

    communities.forEach((comm) => {
      const isSelected = selectedCommunityId === comm.id;
      const elev = getSurfaceElevation(grid, metadata, comm.projected.x, comm.projected.y);
      if (elev === undefined) return;
      const scenePos = projectedToScene(metadata, comm.projected, elev + 12);

      const pinGroup = new THREE.Group();
      pinGroup.position.set(scenePos.x, scenePos.y, scenePos.z);
      pinGroup.userData = { type: 'community', id: comm.id };

      let pinColor = 0x64748b;
      if (comm.prio === 1) pinColor = 0xef4444;
      else if (comm.prio === 2) pinColor = 0xf59e0b;

      // Inner sphere pin
      const sphereGeo = new THREE.SphereGeometry(isSelected ? 30 : 22, 16, 16);
      const sphereMat = new THREE.MeshBasicMaterial({
        color: isSelected ? 0x2563eb : pinColor
      });
      const sphere = new THREE.Mesh(sphereGeo, sphereMat);
      sphere.userData = { type: 'community', id: comm.id };
      pinGroup.add(sphere);

      // Outer ring for selected or priority 1
      if (isSelected || comm.prio === 1) {
        const ringGeo = new THREE.RingGeometry(28, 36, 24);
        ringGeo.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({
          color: isSelected ? 0x93c5fd : 0xfca5a5,
          side: THREE.DoubleSide
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.position.y = -6;
        pinGroup.add(ring);
      }

      // Small vertical stalk connecting marker to ground
      const stalkGeo = new THREE.CylinderGeometry(2, 2, 24, 8);
      const stalkMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
      const stalk = new THREE.Mesh(stalkGeo, stalkMat);
      stalk.position.y = -12;
      pinGroup.add(stalk);

      commGroup.add(pinGroup);
    });

    rootGroup.add(commGroup);
  }

  // 3. Hazards Layer
  if (!options.screenMarkers && (layers.landslide || layers.flood || layers.crossings || layers.status)) {
    const hazardGroup = new THREE.Group();
    hazardGroup.name = 'scenario-hazards';

    hazards.forEach((hz) => {
      if (!hazardLayerVisible(hz, layers)) return;
      const elev = getSurfaceElevation(grid, metadata, hz.projected.x, hz.projected.y);
      if (elev === undefined) return;
      const scenePos = projectedToScene(metadata, hz.projected, elev + 16);

      const hzObj = new THREE.Group();
      hzObj.position.set(scenePos.x, scenePos.y, scenePos.z);
      hzObj.userData = { type: 'hazard', id: hz.id };

      const isSelected = selectedObjectId === `hazard:${hz.id}`;

      // Warning marker geometry (Tetrahedron / Diamond)
      const geo = new THREE.TetrahedronGeometry(isSelected ? 26 : 18);
      const mat = new THREE.MeshBasicMaterial({
        color: hz.kind === 'landslide' ? 0xdc2626 : 0xd97706,
        wireframe: false
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { type: 'hazard', id: hz.id };
      hzObj.add(mesh);

      hazardGroup.add(hzObj);
    });

    rootGroup.add(hazardGroup);
  }

  // 4. Staging FOB Point
  if (layers.staging && !options.screenMarkers) {
    const stagingGroup = new THREE.Group();
    stagingGroup.name = 'scenario-staging';
    const stagingCoords = { x: 399500, y: 2397000 };
    const elev = getSurfaceElevation(grid, metadata, stagingCoords.x, stagingCoords.y);
    if (elev === undefined) return rootGroup;
    const scenePos = projectedToScene(metadata, stagingCoords, elev + 16);

    const fobObj = new THREE.Group();
    fobObj.position.set(scenePos.x, scenePos.y, scenePos.z);
    fobObj.userData = { type: 'poi', id: 'TOWN' };

    const boxGeo = new THREE.BoxGeometry(26, 26, 26);
    const boxMat = new THREE.MeshBasicMaterial({ color: 0x0284c7 });
    const box = new THREE.Mesh(boxGeo, boxMat);
    box.userData = { type: 'poi', id: 'TOWN' };
    fobObj.add(box);

    stagingGroup.add(fobObj);
    rootGroup.add(stagingGroup);
  }

  return rootGroup;
}
