import { describe, expect, it } from 'vitest';
import catalog from '../../../public/scenarios/che-tao/imagery/imagery.json';
import {
  acquisitionLabel,
  analysisSourceInfo,
  availableSarModes,
  defaultAnalysisSelection,
  imageryGroups,
  latestOpticalLayer,
  overviewRasters,
  overviewTooCoarse,
  selectionForCatalog,
  selectedRasters,
  validateImageryCatalog
} from './analysisImagery';

const url = '/scenarios/che-tao/imagery/imagery.json';

describe('prepared analysis imagery', () => {
  const layers = validateImageryCatalog(catalog, url);

  it('defaults to the latest optical imagery independently of catalog order or newer SAR', () => {
    expect(defaultAnalysisSelection.layer).toBe('planet-post');
    expect(latestOpticalLayer([...layers].reverse())?.id).toBe('planet-post');
    const post = layers[0];
    if (post.kind !== 'optical') throw new Error('Optical fixture required');
    const later = {
      ...post,
      id: 'later-planet',
      parts: post.parts.map((part) => ({ ...part, acquired: '2026-10-19T00:00:00Z' }))
    };
    expect(latestOpticalLayer([later, ...layers])?.id).toBe('later-planet');
    expect(latestOpticalLayer(layers.filter((layer) => layer.kind === 'sar'))).toBeUndefined();
  });

  it('offers the clearer 1 September reference as a separate acquisition without changing the latest default', () => {
    const layer = layers.find((layer) => layer.id === 'planet-sep01');
    if (layer?.kind !== 'optical') throw new Error('Reference scene missing');
    expect(layer.parts).toHaveLength(2);
    expect(layer.parts.every((part) => part.acquired.startsWith('2026-09-01'))).toBe(true);
    expect(acquisitionLabel(layer)).toBe('1/9/2026');
    expect(selectedRasters(layers, { ...defaultAnalysisSelection, layer: layer.id })[0].terrain.url).toContain(
      'planet-sep01-mosaic'
    );
  });

  it('retains an explicit off choice but replaces an unavailable layer after a catalog change', () => {
    const before = { ...defaultAnalysisSelection, layer: 'old-dataset-layer', opacity: 0.6 };
    expect(selectionForCatalog(layers, before, true)).toEqual({ ...before, layer: 'planet-post' });
    const off = { ...before, layer: null };
    expect(selectionForCatalog(layers, off, true)).toBe(off);
    const valid = { ...before, layer: 'planet-sep01' };
    expect(selectionForCatalog(layers, valid, true)).toBe(valid);
  });

  it('opens with the overview and asks for the original only when the view shows its detail', () => {
    for (const layer of layers) {
      const rasters = selectedRasters(layers, { ...defaultAnalysisSelection, layer: layer.id });
      const overview = overviewRasters(rasters)!;
      expect(overview[0].web.url).toContain('.web.overview.webp');
      expect(overview[0].web.latLngBounds).toEqual(rasters[0].web.latLngBounds);
      expect(overview[0].terrain.byteLength).toBeLessThan(rasters[0].terrain.byteLength / 2);
    }
    const optical = selectedRasters(layers, defaultAnalysisSelection);
    expect(overviewTooCoarse(optical, 9)).toBe(false);
    expect(overviewTooCoarse(optical, 3)).toBe(true);
    const plain = optical.map(({ terrain, web }) => ({ terrain: { ...terrain, overview: undefined }, web }));
    expect(overviewRasters(plain)).toBeNull();
  });

  it('keeps optical parts and SAR modes with resolved, checksummed assets', () => {
    expect(layers.map((layer) => layer.id)).toEqual([
      'planet-post',
      'planet-pre',
      'planet-sep01',
      'sentinel1',
      'sentinel1-oct11',
      'strix007-oct20'
    ]);
    const post = layers[0];
    expect(post.kind === 'optical' && post.parts).toHaveLength(3);
    expect(selectedRasters(layers, { layer: 'planet-post', sarMode: 'vv', opacity: 1 })).toHaveLength(1);
    expect(selectedRasters(layers, { layer: 'planet-post', sarMode: 'vv', opacity: 1 })[0].terrain.url).toContain(
      'mosaic'
    );
    const raster = selectedRasters(layers, { layer: 'sentinel1', sarMode: 'vh', opacity: 1 })[0];
    expect(raster.terrain.url).toMatch(/^\/scenarios\/che-tao\/imagery\/sentinel1-vh\.utm\.webp$/);
    expect(raster.web.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(selectedRasters(layers, { layer: null, sarMode: 'vv', opacity: 1 })).toEqual([]);
  });

  it('covers the required interpretation point with optical and SAR renderings', () => {
    // 21.74146 N, 104.03 E in EPSG:32648
    const point = { x: 399692, y: 2404525 };
    const covers = (bounds: number[]) =>
      bounds[0] <= point.x && point.x <= bounds[2] && bounds[1] <= point.y && point.y <= bounds[3];
    expect(
      selectedRasters(layers, { layer: 'planet-post', sarMode: 'vv', opacity: 1 }).some((r) => covers(r.terrain.bounds))
    ).toBe(true);
    expect(covers(selectedRasters(layers, { layer: 'sentinel1', sarMode: 'vv', opacity: 1 })[0].terrain.bounds)).toBe(
      true
    );
  });

  it('labels every acquisition day of a mixed-date optical layer', () => {
    expect(acquisitionLabel(layers[0])).toBe('1/9, 12/9/2026');
    expect(acquisitionLabel(layers[1])).toBe('12/4/2026');
    const pre = layers[1];
    expect(pre.kind === 'optical' && pre.parts.every((part) => part.cloudPercent === 0)).toBe(true);
    expect(acquisitionLabel(layers.find((layer) => layer.kind === 'sar')!)).toBe('18/10/2026');
  });

  it('offers only the actual STRIX VV band and falls back from an unavailable remembered channel', () => {
    const layer = layers.find((layer) => layer.id === 'strix007-oct20')!;
    if (layer.kind !== 'sar') throw new Error('SAR fixture required');
    expect(availableSarModes(layer)).toEqual(['vv']);
    expect(layer.acquired).toBe('2026-10-20T18:51:50Z');
    expect(layer.nativePixelM).toBe(1.25);
    expect(layer.pixelM).toBe(5);
    const selection = { layer: layer.id, sarMode: 'vh' as const, opacity: 0.6 };
    expect(selectedRasters(layers, selection)).toEqual([layer.modes.vv]);
    expect(selectionForCatalog(layers, selection, true)).toEqual({ ...selection, sarMode: 'vv' });
    expect(analysisSourceInfo(layers, selection, 'vi')?.credit).toBe('Synspective STRIX-007');
    expect(analysisSourceInfo(layers, selection, 'vi')?.credit).not.toContain('Copernicus');
  });

  it('groups by modality with the latest dates first without mutating the catalog', () => {
    const groups = imageryGroups(layers);
    expect(groups.map((group) => group.kind)).toEqual(['optical', 'sar']);
    expect(groups[1].layers.map((layer) => layer.id)).toEqual(['strix007-oct20', 'sentinel1', 'sentinel1-oct11']);
    expect(groups[0].layers[0].id).toBe('planet-post');
    expect(layers[0].id).toBe('planet-post');
  });

  it('rejects a synthetic composite without its required VH source channel', () => {
    const clone = JSON.parse(JSON.stringify(catalog));
    const strix = clone.layers.find((layer: { id: string }) => layer.id === 'strix007-oct20');
    strix.modes.rgb = strix.modes.vv;
    strix.rangesDb.ratio = [0, 15];
    expect(() => validateImageryCatalog(clone, url)).toThrow(/requires VH/);
  });

  it('rejects inverted bounds, foreign CRS and unsafe file names', () => {
    const clone = () => JSON.parse(JSON.stringify(catalog));
    const inverted = clone();
    inverted.layers[0].parts[0].terrain.bounds = [10, 0, 0, 10];
    const foreign = clone();
    foreign.layers[0].parts[0].terrain.crs = 'EPSG:4326';
    const brokenMosaic = clone();
    brokenMosaic.layers[0].mosaic.terrain.bounds = [0, 1, 0, 2];
    const unsafe = clone();
    unsafe.layers.find((layer: { kind: string }) => layer.kind === 'sar')!.modes!.vv.web.url = '../incident.json';
    for (const value of [inverted, foreign, unsafe, brokenMosaic])
      expect(() => validateImageryCatalog(value, url)).toThrow(/Invalid imagery catalog/);
  });

  it('validates imagery overlay CRS against the workspace CRS including EPSG:32649', () => {
    const utm49 = JSON.parse(JSON.stringify(catalog).replaceAll('EPSG:32648', 'EPSG:32649'));
    expect(validateImageryCatalog(utm49, url, 'EPSG:32649')).toHaveLength(layers.length);
    expect(() => validateImageryCatalog(utm49, url, 'EPSG:32648')).toThrow(/terrain\.crs/);
    expect(() => validateImageryCatalog(catalog, url, 'EPSG:32649')).toThrow(/terrain\.crs/);
    expect(() => validateImageryCatalog(catalog, url, 'EPSG:4326')).toThrow(/crs/i);
  });
});
