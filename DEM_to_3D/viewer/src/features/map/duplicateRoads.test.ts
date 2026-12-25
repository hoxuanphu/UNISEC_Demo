import { describe, expect, it } from 'vitest';
import type { RoadSegment } from '../../types/dear';
import { duplicateRoadIds } from './duplicateRoads';

const road = (id: string, points: Array<[number, number]>, extra: Partial<RoadSegment> = {}) =>
  ({ id, status: 'open', points: points.map(([x, y]) => ({ x, y })), ...extra }) as RoadSegment;

describe('roads surveyed twice', () => {
  const main = [
    road('E9', [
      [0, 0],
      [1000, 0]
    ])
  ];

  it('drops the commune copy that runs beside an incident road', () => {
    expect([
      ...duplicateRoadIds(main, [
        road('copy', [
          [100, 8],
          [900, 12]
        ])
      ])
    ]).toEqual(['copy']);
  });

  it('keeps a road that only touches or crosses it', () => {
    expect(
      duplicateRoadIds(main, [
        road('branch', [
          [500, 0],
          [500, 600]
        ]),
        road('apart', [
          [0, 80],
          [1000, 80]
        ])
      ]).size
    ).toBe(0);
  });

  it('keeps a section with its own closure', () => {
    expect(
      duplicateRoadIds(main, [
        road(
          'closed',
          [
            [100, 8],
            [200, 8]
          ],
          { status: 'blocked' }
        )
      ]).size
    ).toBe(0);
  });
});
