import { describe, expect, it } from 'vitest';
import { mapCaseId, mapCaseReducer, noMapCase, type MapCaseKind } from './mapCase';

describe('map case', () => {
  it('opens one card at a time', () => {
    const kinds: MapCaseKind[] = ['gis', 'area', 'road', 'household'];
    for (const first of kinds)
      for (const second of kinds) {
        const state = mapCaseReducer(mapCaseReducer(noMapCase, { type: 'show', kind: first, id: 'a' }), {
          type: 'show',
          kind: second,
          id: 'b'
        });
        expect(kinds.filter((kind) => mapCaseId(state, kind))).toEqual([second]);
        expect(mapCaseReducer(state, { type: 'close' })).toBe(noMapCase);
      }
  });
  it('returns from a record to the group it was opened from', () => {
    const group = mapCaseReducer(noMapCase, { type: 'show-group', ids: ['a', 'b'] });
    const record = mapCaseReducer(group, { type: 'show', kind: 'gis', id: 'a', keepGroup: true });
    expect(mapCaseReducer(record, { type: 'back-to-group' })).toEqual({ open: null, group: ['a', 'b'] });
    expect(mapCaseReducer(record, { type: 'show', kind: 'road', id: 'r', keepGroup: true }).group).toEqual([]);
  });
  it('closes only records that left the map', () => {
    const state = { open: { kind: 'gis' as const, id: 'a' }, group: ['a', 'b'] };
    expect(mapCaseReducer(state, { type: 'keep-gis', ids: new Set(['a', 'b', 'c']) })).toBe(state);
    expect(mapCaseReducer(state, { type: 'keep-gis', ids: new Set(['b']) })).toEqual({ open: null, group: ['b'] });
    const road = { open: { kind: 'road' as const, id: 'a' }, group: [] };
    expect(mapCaseReducer(road, { type: 'keep-gis', ids: new Set() })).toBe(road);
  });
});
