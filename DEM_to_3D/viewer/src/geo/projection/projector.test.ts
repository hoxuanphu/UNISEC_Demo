import { describe, expect, it } from 'vitest';
import { createProjector, isSupportedProjectedCrs, proj4ForCrs, transformProjected } from './projector';
import { dataCrs, roadGeographic, roadProjected } from '../projection';

describe('multi-CRS projector', () => {
  it('projects independent WGS84 benchmarks accurately in EPSG:32648 and EPSG:32649', () => {
    // Central meridian of UTM Zone 48N is 105°E (false easting = 500,000 m, k0 = 0.9996).
    // Independent WGS84 ellipsoidal meridional arc k0 * M(21°) = 2,322,147.638 m.
    const utm48 = createProjector('EPSG:32648');
    const meridian48 = utm48.toProjected(21.0, 105.0);
    expect(meridian48.x).toBeCloseTo(500_000, 3);
    expect(meridian48.y).toBeCloseTo(2_322_147.638, 2);

    // Central meridian of UTM Zone 49N is 111°E.
    // Independent WGS84 ellipsoidal meridional arc k0 * M(16°) = 1,768,935.376 m.
    const utm49 = createProjector('EPSG:32649');
    const meridian49 = utm49.toProjected(16.0, 111.0);
    expect(meridian49.x).toBeCloseTo(500_000, 3);
    expect(meridian49.y).toBeCloseTo(1_768_935.376, 2);

    // Independent benchmark in Đà Nẵng (Zone 49N): 16.0544°N, 108.2022°E.
    const daNang = utm49.toProjected(16.0544, 108.2022);
    expect(daNang.x).toBeGreaterThan(195_000);
    expect(daNang.x).toBeLessThan(205_000);
    expect(daNang.y).toBeGreaterThan(1_774_000);
    expect(daNang.y).toBeLessThan(1_780_000);
  });

  it('round-trips geographic and projected coordinates cleanly in both zones and across zones', () => {
    for (const [crs, lat, lon] of [
      ['EPSG:32648', 21.712893, 104.04824],
      ['EPSG:32649', 16.0544, 108.2022]
    ] as const) {
      const projector = createProjector(crs);
      const projected = projector.toProjected(lat, lon);
      const geo = projector.toGeographic(projected);
      expect(geo.latitude).toBeCloseTo(lat, 7);
      expect(geo.longitude).toBeCloseTo(lon, 7);
      const back = projector.toProjected(geo.latitude, geo.longitude);
      expect(back.x).toBeCloseTo(projected.x, 3);
      expect(back.y).toBeCloseTo(projected.y, 3);
    }

    const p48 = createProjector('EPSG:32648').toProjected(18.5, 107.8);
    const p49 = transformProjected('EPSG:32648', 'EPSG:32649', p48);
    expect(p49.x).not.toBeCloseTo(p48.x, 0);
    const back48 = transformProjected('EPSG:32649', 'EPSG:32648', p49);
    expect(back48.x).toBeCloseTo(p48.x, 3);
    expect(back48.y).toBeCloseTo(p48.y, 3);
  });

  it('preserves v1 projection API parity with EPSG:32648', () => {
    expect(dataCrs).toBe('EPSG:32648');
    const projector = createProjector(dataCrs);
    const p = roadProjected(21.74146, 104.03);
    expect(p).toEqual(projector.toProjected(21.74146, 104.03));
    expect(roadGeographic(p)).toEqual(projector.toGeographic(p));
  });

  it('rejects unsupported CRS identifiers and non-finite coordinates', () => {
    expect(isSupportedProjectedCrs('EPSG:32648')).toBe(true);
    expect(isSupportedProjectedCrs('EPSG:32649')).toBe(true);
    expect(isSupportedProjectedCrs('EPSG:4326')).toBe(false);
    expect(isSupportedProjectedCrs('EPSG:3857')).toBe(false);
    expect(isSupportedProjectedCrs('EPSG:99999')).toBe(false);
    expect(isSupportedProjectedCrs('')).toBe(false);

    expect(() => proj4ForCrs('EPSG:4326')).toThrow(/Unsupported projected CRS/);
    expect(() => createProjector('EPSG:3857')).toThrow(/Unsupported projected CRS/);
    const utm48 = createProjector('EPSG:32648');
    expect(() => utm48.toProjected(Number.NaN, 104)).toThrow();
    expect(() => utm48.toProjected(95, 104)).toThrow();
    expect(() => utm48.toGeographic({ x: Number.POSITIVE_INFINITY, y: 2400000 })).toThrow();
  });
});
