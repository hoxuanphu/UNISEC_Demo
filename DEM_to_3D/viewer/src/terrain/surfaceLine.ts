import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';

function simplifyPolyline3d(points: number[], toleranceM: number): number[] {
  const count = points.length / 3;
  if (count < 3 || toleranceM <= 0) return points;
  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const tol2 = toleranceM * toleranceM;
  const stack: Array<[number, number]> = [[0, count - 1]];
  while (stack.length) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    const s3 = start * 3,
      e3 = end * 3;
    const ax = points[s3],
      ay = points[s3 + 1],
      az = points[s3 + 2];
    const dx = points[e3] - ax,
      dy = points[e3 + 1] - ay,
      dz = points[e3 + 2] - az;
    const len2 = dx * dx + dy * dy + dz * dz;
    let maxD2 = -1,
      split = -1;
    for (let i = start + 1; i < end; i++) {
      const i3 = i * 3;
      const px = points[i3] - ax,
        py = points[i3 + 1] - ay,
        pz = points[i3 + 2] - az;
      const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy + pz * dz) / len2)) : 0;
      const ex = px - t * dx,
        ey = py - t * dy,
        ez = pz - t * dz;
      const d2 = ex * ex + ey * ey + ez * ez;
      if (d2 > maxD2) {
        maxD2 = d2;
        split = i;
      }
    }
    if (maxD2 > tol2 && split >= 0) {
      keep[split] = 1;
      stack.push([start, split], [split, end]);
    }
  }
  const result: number[] = [];
  for (let i = 0; i < count; i++) if (keep[i]) result.push(points[i * 3], points[i * 3 + 1], points[i * 3 + 2]);
  return result;
}

/** Drape intersections can differ by less than GPU float precision. Drop consecutive
 * coincident vertices and redundant collinear 3D intermediates (such as triangle
 * midpoints added for hole detection) before screen-space extrusion. */
export function surfaceLineGeometry(positions: number[], toleranceM = 0.4): LineGeometry {
  const clean: number[] = [];
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const point = positions.slice(i, i + 3).map(Math.fround);
    if (point.some((value) => !Number.isFinite(value))) throw new Error('Invalid surface line');
    if (clean.length && Math.hypot(point[0] - clean.at(-3)!, point[1] - clean.at(-2)!, point[2] - clean.at(-1)!) < 0.01)
      continue;
    clean.push(...point);
  }
  const simplified = clean.length >= 9 && toleranceM > 0 ? simplifyPolyline3d(clean, toleranceM) : clean;
  const geometry = new LineGeometry();
  if (simplified.length >= 6) geometry.setPositions(simplified);
  else {
    const point = simplified.length ? simplified : [0, 0, 0];
    geometry.setPositions([...point, ...point]);
    geometry.instanceCount = 0;
  }
  return geometry;
}

/** A segment viewed end-on has no screen direction. Avoid dividing by zero; let
 * the ordinary depth test clip it against the terrain rather than drawing a spike. */
export function stabiliseSurfaceLine(material: LineMaterial): LineMaterial {
  material.alphaToCoverage = true;
  material.polygonOffset = true;
  material.polygonOffsetFactor = -1;
  material.polygonOffsetUnits = -1;
  material.onBeforeCompile = (shader) => {
    // Clip both endpoints to the actual near plane before dividing by clip.w.
    // An off-screen segment crossing the eye plane must never extrude a giant quad.
    shader.vertexShader = shader.vertexShader.replace(
      '// clip space',
      `
      if (perspective) {
        float nearZ=projectionMatrix[3][2]/(projectionMatrix[2][2]-1.0);
        if(start.z>nearZ && end.z>nearZ){gl_Position=vec4(2.0,2.0,2.0,1.0);return;}
        if(start.z>nearZ) start.xyz=mix(start.xyz,end.xyz,(nearZ-start.z)/(end.z-start.z));
        if(end.z>nearZ) end.xyz=mix(end.xyz,start.xyz,(nearZ-end.z)/(start.z-end.z));
      }
      // clip space`
    );
    shader.vertexShader = shader.vertexShader.replace(
      'dir = normalize( dir );',
      'float directionLength=length(dir); dir=directionLength>1e-7 ? dir/directionLength : vec2(1.0,0.0);'
    );
    // LineMaterial's antialiased caps replace alpha with coverage. Dense draped
    // segments are mostly caps on screen: retain opacity there as well as on the body.
    shader.fragmentShader = shader.fragmentShader.replace(
      /alpha = 1\.0 - smoothstep\(([^;]+)\);/g,
      'alpha = opacity * (1.0 - smoothstep($1));'
    );
  };
  material.customProgramCacheKey = () => 'surface-line-v3';
  return material;
}
