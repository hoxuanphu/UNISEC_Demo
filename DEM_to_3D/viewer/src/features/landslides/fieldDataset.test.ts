import { describe, expect, it } from 'vitest';
import { parseSpatialInput } from '../geodata/parseSpatialInput';
import { referenceRecords } from '../geodata/referenceDataset';
import { fieldRecords } from './fieldDataset';
import { installPreparedRecords, publishGisDraft, readPublishedGis, publishedGisKey } from '../geodata/publishedGis';
import { landslideAreaOf } from '../../domain/landslides/landslideAreas';
import type { VectorFeature } from '../../geo/vector/types';
const id = 'a'.repeat(64),
  time = '2026-10-19T00:00:00Z';
const features: VectorFeature[] = [
  {
    type: 'Feature',
    properties: { name: 'Scar 1 [0830]', altitudeMode: 'absolute' },
    geometry: { type: 'Point', coordinates: [104.05, 21.78, 1782] }
  },
  {
    type: 'Feature',
    properties: { name: 'Talus' },
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [104.05, 21.78, 0],
          [104.051, 21.78, 0],
          [104.05, 21.781, 0],
          [104.05, 21.78, 0]
        ]
      ]
    }
  }
];
function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() {
      return data.size;
    },
    clear: () => data.clear()
  };
}
describe('prepared field evidence', () => {
  it('preserves survey Z, stable identity and uncertainty without closing roads', () => {
    const records = fieldRecords(features, id, 'survey.kml', 'network', time);
    expect(records).toHaveLength(2);
    expect(records[0].feature.geometry).toEqual(features[0].geometry);
    expect(records[0].feature.properties.altitudeMode).toBe('absolute');
    expect(records[0].id).toBe(fieldRecords(features, id, 'survey.kml', 'network', time)[0].id);
    const area = landslideAreaOf(records[1])!;
    expect(area).toMatchObject({
      state: 'occurred',
      part: 'deposit',
      review: 'unreviewed',
      observedAt: '',
      boundaryAccuracyM: null,
      roadLinks: [],
      sources: ['historical']
    });
  });
  it('installs once and retains later renames and deletions across reload', () => {
    const s = storage(),
      source = { id, records: fieldRecords(features, id, 'survey.kml', 'network', time) };
    const first = installPreparedRecords(source, s);
    expect(installPreparedRecords(source, s).records).toHaveLength(2);
    publishGisDraft('network', first.records, [], [{ ...first.records[0], name: 'Renamed' }], [], s);
    expect(installPreparedRecords(source, s).records.map((r) => r.name)).toEqual(['Renamed']);
    expect(readPublishedGis(s).installedSources).toEqual([id]);
  });
  it('adds a separately sourced corridor without restoring deleted survey features or inventing a landslide AOI', () => {
    const s = storage(),
      source = { id, records: fieldRecords(features, id, 'survey.kml', 'network', time) };
    const first = installPreparedRecords(source, s);
    publishGisDraft('network', first.records, [], [{ ...first.records[0], name: 'Renamed' }], [], s);
    const reference = referenceRecords(
      [
        {
          type: 'Feature',
          id: 'required',
          properties: { name: 'Required imagery point', referenceKind: 'required-imagery-point' },
          geometry: { type: 'Point', coordinates: [104.03, 21.74146] }
        },
        {
          type: 'Feature',
          id: 'aoi',
          properties: { name: 'Image coverage', referenceKind: 'imagery-aoi' },
          geometry: features[1].geometry
        }
      ],
      'b'.repeat(64),
      time
    );
    const next = installPreparedRecords(
      { ...source, additionalSources: [{ id: 'b'.repeat(64), records: reference }] },
      s
    );
    expect(next.records.map((r) => r.name)).toEqual(['Renamed', 'Required imagery point', 'Image coverage']);
    expect(next.installedSources).toEqual([id, 'b'.repeat(64)]);
    expect(next.records[1].feature.geometry).toEqual({ type: 'Point', coordinates: [104.03, 21.74146] });
    expect(landslideAreaOf(next.records[2])).toBeNull();
    expect(next.records[2]).toMatchObject({ role: 'footprint', visible: false });
  });
  it('hides an inactive prepared source while retaining edits and deletions when it returns', () => {
    const s = storage(),
      old = { id, records: fieldRecords(features, id, 'survey.kml', 'network', time) };
    const first = installPreparedRecords(old, s);
    publishGisDraft('network', first.records, [], [{ ...first.records[0], name: 'Reviewed station' }], [], s);
    const current = {
      id: 'c'.repeat(64),
      records: fieldRecords([features[1]], 'c'.repeat(64), 'scars.kml', 'network', time)
    };
    const next = installPreparedRecords(current, s);
    expect(next.records.map((r) => r.name)).toEqual(['Reviewed station', 'Talus']);
    expect(next.records[0]).toMatchObject({ visible: false, feature: { geometry: features[0].geometry } });
    expect(readPublishedGis(s).installedSources).toEqual([id, current.id]);
    const restored = installPreparedRecords(old, s);
    expect(restored.records[0]).toMatchObject({ name: 'Reviewed station', visible: true });
    expect(restored.records[0].feature.properties.dearInactiveSourceVisibility).toBeUndefined();
    expect(restored.records.filter((r) => r.feature.properties.sourceDatasetId === id)).toHaveLength(1);
    expect(restored.records[1].visible).toBe(false);
  });
  it('takes image provenance and the affected road section from KML extended data', () => {
    const outline: VectorFeature = {
      ...features[1],
      properties: {
        name: 'Sạt lở Km 6,2',
        basis: 'PlanetScope change',
        observedAt: '2026-09-12T10:43:27+07:00',
        imageReference: 'PlanetScope PSScene 12/9/2026',
        imageResolutionM: '3',
        boundaryAccuracyM: '6',
        roadId: 'E8',
        fromM: '3912',
        toM: '4013'
      }
    };
    expect(landslideAreaOf(fieldRecords([outline], id, 'scars.kml', 'network', time)[0])).toMatchObject({
      sources: ['imagery'],
      part: 'undifferentiated',
      observedAt: '2026-09-12T10:43:27+07:00',
      imageResolutionM: 3,
      boundaryAccuracyM: 6,
      roadLinks: [{ roadId: 'E8', relation: 'affected', fromM: 3912, toM: 4013 }]
    });
  });
  it('retains source feature identity before preparing a reference record', () => {
    const parsed = parseSpatialInput(
      JSON.stringify({
        type: 'Feature',
        id: 'source-road-12',
        properties: { name: 'Road' },
        geometry: {
          type: 'LineString',
          coordinates: [
            [104, 21],
            [104.01, 21.01]
          ]
        }
      })
    );
    expect(parsed.features[0].id).toBe('source-road-12');
    expect(referenceRecords(parsed.features, id, time)[0].id).toContain('source-road-12');
  });
  it('never marks an installation complete when its atomic write fails', () => {
    const s = storage();
    s.setItem = () => {
      throw new Error('Quota');
    };
    expect(() =>
      installPreparedRecords({ id, records: fieldRecords(features, id, 'survey.kml', 'network', time) }, s)
    ).toThrow('Quota');
    expect(s.getItem(publishedGisKey)).toBeNull();
  });
});
